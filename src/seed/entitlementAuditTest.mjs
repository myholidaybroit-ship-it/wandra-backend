import { MongoMemoryServer } from 'mongodb-memory-server'
import mongoose from 'mongoose'

const mongod = await MongoMemoryServer.create()
process.env.MONGODB_URI = mongod.getUri('wandra')
process.env.JWT_SECRET = 'entitlement-audit-secret'
process.env.NODE_ENV = 'test'
process.env.SUPER_ADMIN_EMAIL = 'admin@wandra.travel'
process.env.SUPER_ADMIN_PASSWORD = 'wandra@admin'

let pass = 0
const ok = (condition, label) => {
  if (!condition) throw new Error(`FAILED: ${label}`)
  pass += 1
  console.log('  ok', label)
}
const section = (label) => console.log(`\n\x1b[1m▐ ${label}\x1b[0m`)

const { connectDB } = await import('../config/db.js')
await connectDB()
const { runSeed } = await import('./seedRunner.js')
await runSeed({ fresh: true, quiet: true })
const { createApp } = await import('../app.js')
const Agency = (await import('../models/Agency.js')).default
const server = createApp().listen(0)
const base = `http://localhost:${server.address().port}`

const req = async (method, path, { token, body } = {}) => {
  const response = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: response.status, json: await response.json().catch(() => ({})) }
}

try {
  const admin = await req('POST', '/api/admin/auth/login', { body: { email: process.env.SUPER_ADMIN_EMAIL, password: process.env.SUPER_ADMIN_PASSWORD } })
  const aTok = admin.json.token
  ok(admin.status === 200 && aTok, 'super-admin session established')

  section('Canonical catalog + validated admin controls')
  const catalog = await req('GET', '/api/admin/feature-catalog', { token: aTok })
  ok(catalog.json.groups.flatMap((group) => group.features).length > 100, 'feature catalog comes from the backend')
  ok(catalog.json.roleModules.length > 10, 'role-permission catalog comes from the backend')
  ok((await req('PATCH', '/api/admin/plans/Pro/features', { token: aTok, body: { key: 'fake.feature', value: true } })).status === 400, 'unknown plan feature is rejected')
  ok((await req('PATCH', '/api/admin/plans/Pro/limits', { token: aTok, body: { key: 'fake_limit', value: 1 } })).status === 400, 'unknown plan limit is rejected')
  ok((await req('PATCH', '/api/admin/plans/Pro/limits', { token: aTok, body: { key: 'clients', value: -2 } })).status === 400, 'invalid negative limit is rejected')
  const priced = await req('PATCH', '/api/admin/plans/Pro', { token: aTok, body: { price: 1234, seatPrice: 321, annualDiscountPercent: 5 } })
  ok(priced.json.price === 1234 && priced.json.seatPrice === 321, 'plan and seat prices persist dynamically')

  section('Agency plan assignment + fail-closed feature gates')
  const created = await req('POST', '/api/admin/agencies', { token: aTok, body: {
    name: 'Gate Travels', owner: 'Owner', email: 'owner@gate.test', phone: '9000000000', password: 'owner-pass-1',
  } })
  const agencyId = created.json.id
  ok(created.status === 201 && created.json.password === 'owner-pass-1', 'agency provisioned and one-time password returned')
  ok((await req('GET', `/api/admin/agencies/${agencyId}`, { token: aTok })).json.password === undefined, 'password is not stored or re-exposed')
  const login = await req('POST', '/api/auth/login', { body: { email: 'owner@gate.test', password: 'owner-pass-1' } })
  const ownerTok = login.json.token
  ok(login.status === 200 && ownerTok, 'owner authentication works')
  ok((await req('GET', '/api/itinerary-templates', { token: ownerTok })).status === 402, 'Free plan blocks template access')
  ok((await req('GET', '/api/users', { token: ownerTok })).status === 402, 'Free plan blocks paid team listing')

  // the feature map's keys are LITERAL dotted strings ('dashboard.view'), which
  // $unset can't address — it would look for a nested features.dashboard object
  {
    const agDoc = await Agency.findById(agencyId)
    const stripped = { ...(agDoc.features || {}) }
    delete stripped['dashboard.view']
    agDoc.features = stripped
    agDoc.markModified('features')
    await agDoc.save()
  }
  ok((await req('GET', '/api/dashboard', { token: ownerTok })).status === 402, 'missing entitlement fails closed')
  await req('POST', `/api/admin/agencies/${agencyId}/features/reset`, { token: aTok })

  const lead = await req('POST', '/api/clients', { token: ownerTok, body: { name: 'Free Lead', phone: '9', source: 'Referral' } })
  ok(lead.status === 201, 'enabled Free create feature works')
  ok((await req('DELETE', `/api/clients/${lead.json.id}`, { token: ownerTok })).status === 402, 'disabled Free delete feature is enforced')

  const activated = await req('POST', `/api/admin/agencies/${agencyId}/activate-pro`, { token: aTok, body: {
    method: 'UPI', originalPrice: 14808, discountPercent: 10, amount: 1, reference: 'AUDIT-1',
  } })
  ok(activated.status === 201 && activated.json.agency.plan === 'Pro', 'recorded payment assigns Pro')
  ok(activated.json.transaction.amount === 13327 && activated.json.transaction.discount === 1481, 'billing ledger recomputes price and ignores forged totals')
  ok((await req('POST', `/api/admin/agencies/${agencyId}/activate-pro`, { token: aTok, body: { method: 'UPI', originalPrice: 1, reference: 'DUP' } })).status === 409, 'duplicate activation is rejected')

  section('Team seats, roles, assignment, and live session revocation')
  const staff = await req('POST', `/api/admin/agencies/${agencyId}/users`, { token: aTok, body: {
    name: 'Asha', email: 'asha@gate.test', role: 'Sales', password: 'asha-pass-1',
  } })
  ok(staff.status === 201, 'admin provisions a valid paid seat')
  ok((await req('POST', `/api/admin/agencies/${agencyId}/users`, { token: aTok, body: { name: 'Bad', email: 'bad@gate.test', role: 'Missing', password: 'valid-pass-1' } })).status === 400, 'unknown role assignment is rejected')
  const roles = await req('GET', `/api/admin/agencies/${agencyId}/roles`, { token: aTok })
  const salesRole = roles.json.items.find((role) => role.name === 'Sales')
  ok((await req('PATCH', `/api/admin/agencies/${agencyId}/roles/${salesRole.id}`, { token: aTok, body: { key: 'fakePerm', value: true } })).status === 400, 'unknown role permission is rejected')

  ok((await req('POST', '/api/assignment/rules', { token: ownerTok, body: { values: ['Goa'], members: ['Nobody'] } })).status === 400, 'assignment rejects non-active members')
  const firstRule = await req('POST', '/api/assignment/rules', { token: ownerTok, body: { name: 'Goa', values: ['Goa'], members: ['Asha'] } })
  const secondRule = await req('POST', '/api/assignment/rules', { token: ownerTok, body: { name: 'Web', field: 'source', values: ['Website'], members: ['Asha'] } })
  const reverse = [...secondRule.json.rules].reverse()
  const reordered = await req('PATCH', '/api/assignment', { token: ownerTok, body: { rules: reverse } })
  ok(reordered.json.rules[0].id === reverse[0].id, 'assignment rule priority persists')
  const assigned = await req('POST', '/api/clients', { token: ownerTok, body: { name: 'Goa Lead', interest: 'Goa', source: 'Referral' } })
  ok(assigned.json.query.assignee === 'Asha', 'live assignment rule routes the lead')
  await req('PATCH', `/api/admin/agencies/${agencyId}/features`, { token: aTok, body: { key: 'team.round_robin', value: false } })
  const unassigned = await req('POST', '/api/clients', { token: ownerTok, body: { name: 'No Route', interest: 'Goa', source: 'Referral' } })
  ok(!unassigned.json.query.assignee, 'round-robin switch disables automatic routing')
  ok((await req('PATCH', '/api/assignment', { token: ownerTok, body: { enabled: false } })).status === 402, 'round-robin mutations are gated too')
  await req('PATCH', `/api/admin/agencies/${agencyId}/features`, { token: aTok, body: { key: 'team.round_robin', value: true } })

  const staffLogin = await req('POST', '/api/auth/login', { body: { email: 'asha@gate.test', password: 'asha-pass-1' } })
  const staffTok = staffLogin.json.token
  await req('PATCH', `/api/admin/agencies/${agencyId}/users/${staff.json.id}`, { token: aTok, body: { status: 'Inactive' } })
  ok((await req('GET', '/api/config', { token: staffTok })).status === 403, 'inactive user loses an already-issued session')
  await req('PATCH', `/api/admin/agencies/${agencyId}/users/${staff.json.id}`, { token: aTok, body: { status: 'Active' } })
  const activeAgain = await req('POST', '/api/auth/login', { body: { email: 'asha@gate.test', password: 'asha-pass-1' } })
  await req('PATCH', `/api/admin/agencies/${agencyId}/users/${staff.json.id}`, { token: aTok, body: { password: 'asha-pass-2' } })
  ok((await req('GET', '/api/config', { token: activeAgain.json.token })).status === 401, 'password reset revokes existing sessions')
  ok((await req('POST', '/api/auth/login', { body: { email: 'asha@gate.test', password: 'asha-pass-2' } })).status === 200, 'new password authenticates')

  section('Plan propagation, public gates, and dynamic billing configuration')
  await req('PATCH', '/api/admin/plans/Pro/features', { token: aTok, body: { key: 'invoices.create', value: false } })
  await req('POST', '/api/admin/plans/Pro/apply', { token: aTok })
  ok((await req('POST', '/api/invoices', { token: ownerTok, body: { clientName: 'Blocked', gst: false, items: [] } })).status === 402, 'plan edits propagate to agency action gates')
  await req('POST', '/api/admin/plans/Pro/reset', { token: aTok })
  await req('POST', '/api/admin/plans/Pro/apply', { token: aTok })

  await req('PATCH', `/api/admin/agencies/${agencyId}/features`, { token: aTok, body: { key: 'reviews.public_gallery', value: false } })
  ok((await req('GET', `/api/public/stories/${created.json.code}`)).status === 404, 'public gallery obeys agency entitlement')

  const settings = await req('PATCH', '/api/admin/support/settings', { token: aTok, body: {
    companyName: 'Wandra', email: 'billing@example.test', paymentAccountName: 'Wandra Billing',
    paymentBankName: 'Dynamic Bank', paymentAccountNumber: '12345', paymentIfsc: 'TEST0001',
  } })
  const crmSettings = await req('GET', '/api/support', { token: ownerTok })
  ok(settings.json.paymentBankName === 'Dynamic Bank' && crmSettings.json.paymentBankName === 'Dynamic Bank', 'admin billing details drive the CRM dynamically')

  const duplicateOwner = await req('POST', '/api/admin/agencies', { token: aTok, body: {
    name: 'Duplicate', owner: 'Duplicate', email: 'asha@gate.test', password: 'duplicate-pass-1',
  } })
  ok(duplicateOwner.status === 409, 'login emails are globally unique across tenants')

  console.log(`\n\x1b[32mOK ENTITLEMENT + AUTH AUDIT PASSED\x1b[0m — ${pass} checks`)
} finally {
  await new Promise((resolve) => server.close(resolve))
  await mongoose.disconnect()
  await mongod.stop()
}
