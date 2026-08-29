/**
 * Follow-ups + gatekeeper suite. Exercises the whole action layer against an
 * in-memory MongoDB: rule automation on every milestone of the trip flow, the
 * manual queue, per-tenant rule config with its plan cap, and BOTH halves of
 * the gate (plan feature ⇒ 402, role permission ⇒ 403).
 * Run:  node src/seed/followupsTest.mjs
 */
import { MongoMemoryServer } from 'mongodb-memory-server'
import mongoose from 'mongoose'

const mongod = await MongoMemoryServer.create()
process.env.MONGODB_URI = mongod.getUri('wandra')
process.env.JWT_SECRET = 'test-secret'
process.env.NODE_ENV = 'test'
process.env.SUPER_ADMIN_EMAIL = 'admin@wandra.travel'
process.env.SUPER_ADMIN_PASSWORD = 'wandra@admin'

let pass = 0
const failures = []
const ok = (cond, label) => {
  if (cond) { pass++; console.log('  ok', label) }
  else { failures.push(label); console.error('  x', label) }
}
const section = (t) => console.log(`\n\x1b[1m▐ ${t}\x1b[0m`)

const { connectDB } = await import('../config/db.js')
await connectDB()
const { runSeed } = await import('./seedRunner.js')
await runSeed({ fresh: true, quiet: true })

const { createApp } = await import('../app.js')
const server = createApp().listen(0)
const base = `http://localhost:${server.address().port}`

const req = async (method, path, { token, body } = {}) => {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  return { status: res.status, json: await res.json().catch(() => ({})) }
}

const day = (n) => new Date(Date.now() + n * 86400e3).toISOString().slice(0, 10)
/** Every open auto task on the tenant, keyed by rule. */
const rulesOn = async (token) => {
  const { json } = await req('GET', '/api/tasks', { token })
  return (json.items || []).filter((t) => t.auto && t.status === 'open').map((t) => t.rule)
}

try {
  const Task = (await import('../models/Task.js')).default
  const Client = (await import('../models/Client.js')).default

  // ── setup: a Pro agency (all task features on) ──
  const aTok = (await req('POST', '/api/admin/auth/login', { body: { email: 'admin@wandra.travel', password: 'wandra@admin' } })).json.token
  const ag = (await req('POST', '/api/admin/agencies', {
    token: aTok,
    body: { name: 'Follow Travels', owner: 'Owner', email: 'owner@follow.io', phone: '+91 90000 00001', city: 'Srinagar', password: 'pw-owner' },
  })).json
  await req('POST', `/api/admin/agencies/${ag.id}/activate-pro`, { token: aTok, body: { method: 'UPI', originalPrice: 999, amount: 999, reference: 'R1' } })
  const cTok = (await req('POST', '/api/auth/login', { body: { email: 'owner@follow.io', password: 'pw-owner' } })).json.token

  section('Session exposes a resolved permission map')
  const me = (await req('GET', '/api/auth/me', { token: cTok })).json
  ok(me.perms && me.perms.clients === true && me.perms.tasks === true, 'admin session: perms map present')
  ok(me.perms.tasksTeam === true, 'admin session: can see the team queue')
  ok(me.canSeePricing === true, 'canSeePricing derives from the same map')

  section('Empty queue on a fresh tenant')
  ok((await req('GET', '/api/tasks', { token: cTok })).json.total === 0, 'no follow-ups to start with')
  const sum0 = (await req('GET', '/api/tasks/summary', { token: cTok })).json
  ok(sum0.overdue === 0 && sum0.today === 0 && sum0.due === 0, 'summary is honest zeros')

  section('Milestone: a new lead schedules its first call')
  const lead = (await req('POST', '/api/clients', {
    token: cTok, body: { name: 'Rehan Q', phone: '9001', interest: 'Kashmir 5N', source: 'Website' },
  })).json
  ok((await rulesOn(cTok)).includes('lead.first_contact'), 'lead.first_contact created')
  const leadTask = (await req('GET', `/api/tasks?linkKind=client&linkId=${lead.id}`, { token: cTok })).json.items[0]
  ok(leadTask.title.includes('Rehan Q') && leadTask.type === 'call' && leadTask.priority === 'high', 'task is titled, typed and prioritised')
  ok(leadTask.link.code === lead.code && leadTask.link.kind === 'client', 'task links back to the lead')
  ok(leadTask.assigneeName === 'Owner', 'task lands on the lead owner')

  section('Rule engine is idempotent')
  await req('PATCH', `/api/clients/${lead.id}`, { token: cTok, body: { interest: 'Kashmir 6N' } })
  await req('PATCH', `/api/clients/${lead.id}`, { token: cTok, body: { interest: 'Kashmir 7N' } })
  ok((await Task.countDocuments({ rule: 'lead.first_contact' })) === 1, 're-running a milestone never duplicates a task')

  section('Manual follow-ups: create → snooze → complete → reopen → delete')
  const made = await req('POST', '/api/tasks', {
    token: cTok, body: { title: 'Send hotel options', type: 'whatsapp', priority: 'normal', dueAt: day(1), notes: 'Two options' },
  })
  ok(made.status === 201 && made.json.auto === false, 'manual task created')
  const tid = made.json.id
  const snoozed = await req('POST', `/api/tasks/${tid}/snooze`, { token: cTok, body: { days: 3 } })
  ok(snoozed.status === 200 && snoozed.json.snoozeCount === 1 && new Date(snoozed.json.dueAt) > new Date(made.json.dueAt), 'snooze pushes the due date and is counted')
  ok((await req('POST', `/api/tasks/${tid}/snooze`, { token: cTok, body: { days: 0 } })).status === 400, 'snooze rejects a nonsense window')
  const done = await req('POST', `/api/tasks/${tid}/complete`, { token: cTok, body: { outcome: 'Shared 2 options' } })
  ok(done.json.status === 'done' && done.json.outcome === 'Shared 2 options' && done.json.completedByName === 'Owner', 'complete records who and what')
  ok((await req('POST', `/api/tasks/${tid}/reopen`, { token: cTok })).json.status === 'open', 'reopen works')
  ok((await req('DELETE', `/api/tasks/${tid}`, { token: cTok })).json.ok, 'delete works')
  ok((await req('POST', '/api/tasks', { token: cTok, body: { title: '', dueAt: day(1) } })).status === 400, 'a task needs a title')
  ok((await req('POST', '/api/tasks', { token: cTok, body: { title: 'x' } })).status === 400, 'a task needs a due date')

  section('Milestone: quote sent → quote chased')
  const pkg = (await req('POST', '/api/packages', {
    token: cTok,
    body: { client: lead.id, clientName: 'Rehan Q', destination: 'Kashmir', nights: 5, days: 6, startDate: day(30), pricing: { packageCost: 60000 } },
  })).json
  await req('PATCH', `/api/packages/${pkg.id}/status`, { token: cTok, body: { status: 'Quoted' } })
  ok((await rulesOn(cTok)).includes('quote.followup'), 'quote.followup created when the quote goes out')
  const quoteTask = await Task.findOne({ rule: 'quote.followup' })
  ok(quoteTask.assigneeName === 'Owner', 'the quote chase inherits the lead owner, never the agency name')
  ok(!(await rulesOn(cTok)).includes('quote.last_call'), 'quote.last_call stays off (not a default rule)')

  section('Milestone: booking → the whole trip runway')
  const booking = (await req('POST', '/api/bookings/from-package', { token: cTok, body: { packageId: pkg.id } })).json
  const afterBooking = await rulesOn(cTok)
  ok(!afterBooking.includes('quote.followup'), 'chasing the quote stops once it converts')
  ok(afterBooking.includes('booking.documents'), 'booking.documents scheduled')
  ok(afterBooking.includes('booking.balance'), 'booking.balance scheduled')
  ok(afterBooking.includes('trip.predeparture'), 'trip.predeparture scheduled')
  ok(afterBooking.includes('trip.review'), 'trip.review scheduled')
  const balTask = await Task.findOne({ rule: 'booking.balance' })
  const depTask = await Task.findOne({ rule: 'trip.predeparture' })
  const revTask = await Task.findOne({ rule: 'trip.review' })
  ok(balTask.dueAt < depTask.dueAt, 'balance is chased before the pre-departure check')
  ok(depTask.dueAt < revTask.dueAt, 'the testimonial ask lands after the trip')
  ok(new Date(depTask.dueAt).toISOString().slice(0, 10) === day(27), 'pre-departure sits 3 days before travel')

  section('Milestone: paying the balance retires its chase')
  await req('POST', `/api/bookings/${booking.id}/payments`, { token: cTok, body: { date: day(0), method: 'UPI', reference: 'P1', amount: booking.value } })
  ok(!(await rulesOn(cTok)).includes('booking.balance'), 'balance chase cancelled once the money is in')
  ok((await Task.findOne({ rule: 'booking.balance' })).status === 'cancelled', 'it is cancelled, not deleted — the history survives')

  section('Milestone: invoices chase themselves')
  const inv = (await req('POST', '/api/invoices', {
    token: cTok,
    body: { clientName: 'Rehan Q', client: lead.id, issueDate: day(0), dueDate: day(10), status: 'Unpaid', items: [{ description: 'Trip', qty: 1, rate: 50000, tax: 0 }] },
  })).json
  const invRules = await rulesOn(cTok)
  ok(invRules.includes('invoice.due') && invRules.includes('invoice.overdue'), 'due + overdue chases scheduled')
  // an invoice that is ALREADY late only needs the overdue chase — two nags on
  // the same day is noise, not diligence
  const late = (await req('POST', '/api/invoices', {
    token: cTok,
    body: { clientName: 'Late Payer', issueDate: day(-20), dueDate: day(-5), status: 'Unpaid', items: [{ description: 'Trip', qty: 1, rate: 1000, tax: 0 }] },
  })).json
  const lateTasks = await Task.find({ agency: ag.id, 'link.id': late.id, status: 'open' })
  ok(lateTasks.length === 1 && lateTasks[0].rule === 'invoice.overdue', 'an already-late invoice gets one chase, not two')
  await req('POST', `/api/invoices/${inv.id}/payments`, { token: cTok, body: { date: day(0), method: 'UPI', reference: 'P2', amount: 50000 } })
  const paidOpen = await Task.countDocuments({ agency: ag.id, 'link.id': inv.id, status: 'open' })
  ok(paidOpen === 0, 'paying in full retires both chases on that invoice')
  ok((await Task.countDocuments({ agency: ag.id, 'link.id': late.id, status: 'open' })) === 1, 'and leaves other invoices alone')

  section('Cold-lead rescue sweeps leads nobody has touched')
  const cold = await Client.create({ agency: ag.id, code: 'CLI-COLD', name: 'Cold Lead', tripStatus: 'New Query', query: { assignee: 'Owner' } })
  await Client.updateOne({ _id: cold._id }, { $set: { updatedAt: new Date(Date.now() - 30 * 86400e3) } }, { timestamps: false })
  await req('GET', '/api/tasks', { token: cTok })
  ok((await Task.countDocuments({ rule: 'lead.stale', 'link.id': cold._id })) === 1, 'a stale lead surfaces on the next queue load')
  await req('GET', '/api/tasks', { token: cTok })
  ok((await Task.countDocuments({ rule: 'lead.stale', 'link.id': cold._id })) === 1, 'the sweep does not pile up duplicates')

  section('Summary powers the bell, the badge and the dashboard card')
  const sum = (await req('GET', '/api/tasks/summary', { token: cTok })).json
  ok(sum.total > 0 && sum.due === sum.overdue + sum.today, 'summary buckets add up')
  ok(Array.isArray(sum.next) && sum.next.length > 0, 'summary carries the next few actions')
  ok(sum.scope === 'team', 'an admin sees the team scope')

  section('Automation rules are tenant config, capped by the plan')
  const rules = (await req('GET', '/api/tasks/rules', { token: cTok })).json
  ok(rules.catalog.length === 11 && rules.rules['quote.followup'].enabled === true, 'rule catalog + tenant config returned')
  ok(rules.limit === -1, 'Pro gets unlimited active rules')
  ok((await req('PATCH', '/api/tasks/rules', { token: cTok, body: { key: 'quote.last_call', enabled: true } })).json.rules['quote.last_call'].enabled === true, 'a rule can be switched on')
  ok((await req('PATCH', '/api/tasks/rules', { token: cTok, body: { key: 'trip.review', offset: 5 } })).json.rules['trip.review'].offset === 5, 'a rule offset can be tuned')
  ok((await req('PATCH', '/api/tasks/rules', { token: cTok, body: { key: 'nope.nope', enabled: true } })).status === 400, 'unknown rules are rejected')
  ok((await req('PATCH', '/api/tasks/rules', { token: cTok, body: { key: 'trip.review', offset: 9999 } })).status === 400, 'absurd offsets are rejected')

  await req('PATCH', `/api/admin/agencies/${ag.id}/limits`, { token: aTok, body: { key: 'auto_rules', value: 2 } })
  const capped = await req('PATCH', '/api/tasks/rules', { token: cTok, body: { key: 'lead.stale', enabled: true } })
  ok(capped.status === 402 && /allows 2 active/.test(capped.json.error || ''), 'the auto_rules plan cap blocks a new toggle (402)')

  // …and the cap BINDS, rather than being advisory: dropping the allowance on a
  // tenant that already had ten rules ticked must stop eight of them running.
  const cappedView = (await req('GET', '/api/tasks/rules', { token: cTok })).json
  ok(cappedView.active === 2, 'only 2 rules actually run under a cap of 2')
  ok(Object.values(cappedView.rules).filter((r) => r.cappedOut).length > 0, 'the rest are reported as capped out, not as running')
  const capLead = (await req('POST', '/api/clients', { token: cTok, body: { name: 'Capped Lead', phone: '9009' } })).json
  ok((await Task.countDocuments({ agency: ag.id, 'link.id': capLead.id, rule: 'lead.first_contact' })) === 1, 'a rule inside the allowance still fires')
  const capInv = (await req('POST', '/api/invoices', {
    token: cTok, body: { clientName: 'Capped', issueDate: day(0), dueDate: day(10), status: 'Unpaid', items: [{ description: 'x', qty: 1, rate: 10, tax: 0 }] },
  })).json
  ok((await Task.countDocuments({ agency: ag.id, 'link.id': capInv.id })) === 0, 'a rule pushed past the allowance does not fire')

  await req('PATCH', `/api/admin/agencies/${ag.id}/limits`, { token: aTok, body: { key: 'auto_rules', value: -1 } })
  ok((await req('GET', '/api/tasks/rules', { token: cTok })).json.active > 2, 'lifting the cap brings the rules back')

  section('GATE 1 — the plan feature (admin-controlled ⇒ 402)')
  await req('PATCH', `/api/admin/agencies/${ag.id}/features`, { token: aTok, body: { key: 'tasks.automation', value: false } })
  ok((await req('PATCH', '/api/tasks/rules', { token: cTok, body: { key: 'trip.review', enabled: false } })).status === 402, 'automation off ⇒ rule edits blocked')
  const before = await Task.countDocuments({ rule: 'lead.first_contact' })
  await req('POST', '/api/clients', { token: cTok, body: { name: 'No Auto', phone: '9002' } })
  ok((await Task.countDocuments({ rule: 'lead.first_contact' })) === before, 'automation off ⇒ no tasks generated at all')
  await req('PATCH', `/api/admin/agencies/${ag.id}/features`, { token: aTok, body: { key: 'tasks.automation', value: true } })

  await req('PATCH', `/api/admin/agencies/${ag.id}/features`, { token: aTok, body: { key: 'tasks.view', value: false } })
  ok((await req('GET', '/api/tasks', { token: cTok })).status === 402, 'tasks.view off ⇒ the whole module returns 402')
  await req('PATCH', `/api/admin/agencies/${ag.id}/features`, { token: aTok, body: { key: 'tasks.view', value: true } })
  ok((await req('GET', '/api/tasks', { token: cTok })).status === 200, 're-enabling restores access')

  await req('PATCH', `/api/admin/agencies/${ag.id}/features`, { token: aTok, body: { key: 'tasks.snooze', value: false } })
  const t2 = (await req('POST', '/api/tasks', { token: cTok, body: { title: 'Gated', dueAt: day(2) } })).json
  ok((await req('POST', `/api/tasks/${t2.id}/snooze`, { token: cTok, body: { days: 1 } })).status === 402, 'snooze can be sold separately (402)')
  await req('PATCH', `/api/admin/agencies/${ag.id}/features`, { token: aTok, body: { key: 'tasks.snooze', value: true } })

  section('GATE 2 — the role permission (⇒ 403)')
  const accountant = (await req('POST', `/api/admin/agencies/${ag.id}/users`, {
    token: aTok, body: { name: 'Farah A', email: 'farah@follow.io', role: 'Accounts', password: 'pw-acct-1' },
  })).json
  const fTok = (await req('POST', '/api/auth/login', { body: { email: 'farah@follow.io', password: 'pw-acct-1' } })).json.token
  ok(fTok, 'accountant logs in')
  ok((await req('GET', '/api/clients', { token: fTok })).status === 403, 'Accounts role blocked from clients')
  ok((await req('GET', '/api/packages', { token: fTok })).status === 403, 'Accounts role blocked from the quote builder')
  ok((await req('GET', '/api/quotations', { token: fTok })).status === 403, 'quotations follow the builder permission')
  ok((await req('GET', '/api/hotels', { token: fTok })).status === 403, 'Accounts role blocked from master data')
  ok((await req('PATCH', '/api/agency', { token: fTok, body: { city: 'Nope' } })).status === 403, 'Accounts role cannot edit agency settings')
  ok((await req('GET', '/api/invoices', { token: fTok })).status === 200, 'Accounts role CAN reach invoices')
  ok((await req('GET', '/api/bookings', { token: fTok })).status === 200, 'Accounts role CAN reach bookings')
  ok((await req('GET', '/api/tasks', { token: fTok })).status === 200, 'follow-ups are open to every role by default')
  const fMe = (await req('GET', '/api/auth/me', { token: fTok })).json
  ok(fMe.perms.clients === false && fMe.perms.invoices === true && fMe.perms.tasks === true, 'the session map matches what the API enforces')

  section('Follow-up visibility follows the role too')
  const owned0 = (await req('GET', '/api/tasks', { token: cTok })).json
  const mine = (await req('GET', '/api/tasks', { token: fTok })).json
  ok(mine.scope === 'mine', 'without tasksTeam a user is scoped to their own queue')
  ok(mine.items.every((t) => !t.assigneeName || t.assigneeName === 'Farah A'),
    "their queue holds only their own work plus the unclaimed pool — nothing owned by a teammate")
  ok(mine.items.some((t) => !t.assigneeName) && mine.total < owned0.total,
    'unowned chases (e.g. an overdue invoice) stay pickable, but the teammate-owned ones are hidden')
  const owned = (await req('GET', '/api/tasks', { token: cTok })).json
  ok(owned.scope === 'team' && owned.total > 0, 'an admin sees the whole team queue')
  const steal = await req('POST', '/api/tasks', { token: fTok, body: { title: 'For someone else', dueAt: day(1), assigneeName: 'Owner' } })
  ok(steal.status === 403, 'without tasksTeam a user cannot assign work to others')
  const own = await req('POST', '/api/tasks', { token: fTok, body: { title: 'My own chase', dueAt: day(1) } })
  ok(own.status === 201 && own.json.assigneeName === 'Farah A', 'a task defaults to its creator')
  ok((await req('GET', '/api/tasks', { token: fTok })).json.total === mine.total + 1, 'and it shows up in their own queue')
  const ownersOwn = owned.items.find((t) => t.assigneeName === 'Owner')
  ok((await req('PATCH', `/api/tasks/${ownersOwn.id}`, { token: fTok, body: { title: 'hijack' } })).status === 404, "a user cannot touch someone else's follow-up")

  await req('PATCH', `/api/admin/agencies/${ag.id}/roles/${(await req('GET', '/api/roles', { token: cTok })).json.items.find((r) => r.name === 'Accounts').id}`, {
    token: aTok, body: { key: 'tasksTeam', value: true },
  })
  const fTok2 = (await req('POST', '/api/auth/login', { body: { email: 'farah@follow.io', password: 'pw-acct-1' } })).json.token
  ok((await req('GET', '/api/tasks', { token: fTok2 })).json.scope === 'team', 'granting tasksTeam in the admin panel widens the CRM scope')

  section('Both gates apply — plan first, then role')
  await req('PATCH', `/api/admin/agencies/${ag.id}/features`, { token: aTok, body: { key: 'tasks.team_board', value: false } })
  const fTok3 = (await req('POST', '/api/auth/login', { body: { email: 'farah@follow.io', password: 'pw-acct-1' } })).json.token
  ok((await req('GET', '/api/tasks', { token: fTok3 })).json.scope === 'mine', 'the plan can revoke a team board the role still grants')
  await req('PATCH', `/api/admin/agencies/${ag.id}/features`, { token: aTok, body: { key: 'tasks.team_board', value: true } })

  section('Tenant isolation')
  const ag2 = (await req('POST', '/api/admin/agencies', {
    token: aTok, body: { name: 'Rival Tours', owner: 'Rival', email: 'rival@x.io', phone: '+91 90000 00002', city: 'Goa', password: 'pw-rival' },
  })).json
  const rTok = (await req('POST', '/api/auth/login', { body: { email: 'rival@x.io', password: 'pw-rival' } })).json.token
  ok((await req('GET', '/api/tasks', { token: rTok })).json.total === 0, 'a second tenant sees none of the first tenant follow-ups')
  ok((await req('PATCH', `/api/tasks/${owned.items[0].id}`, { token: rTok, body: { title: 'x' } })).status === 404, 'and cannot patch one by id')
  ok((await req('DELETE', `/api/tasks/${owned.items[0].id}`, { token: rTok })).status === 404, 'nor delete one by id')

  section('Deleting a record clears its follow-ups')
  const openBefore = await Task.countDocuments({ 'link.id': lead._id ?? lead.id })
  await req('DELETE', `/api/clients/${lead.id}`, { token: cTok })
  ok(openBefore >= 0 && (await Task.countDocuments({ agency: ag.id, auto: true, 'link.kind': 'client', 'link.id': lead.id })) === 0, 'auto tasks vanish with their source record')
} catch (e) {
  failures.push(`THREW: ${e.message}`)
  console.error('\n Threw:', e)
} finally {
  console.log('\n' + '═'.repeat(48))
  if (failures.length) {
    console.log(`\x1b[31mFAIL\x1b[0m — ${pass} passed, ${failures.length} failed`)
    failures.forEach((f) => console.log('  -', f))
  } else {
    console.log(`\x1b[32mOK ALL FOLLOW-UP + GATEKEEPER CHECKS PASSED\x1b[0m — ${pass} passed`)
  }
  server.close()
  await mongoose.disconnect()
  await mongod.stop()
  process.exit(failures.length ? 1 : 0)
}
