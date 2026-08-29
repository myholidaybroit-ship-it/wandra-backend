/**
 * Follow-up automation — the rule engine that turns each milestone of the trip
 * flow (lead in → quote sent → booking → departure → invoice due → trip done)
 * into a dated next action for the right person.
 *
 * Design notes:
 *  - Every rule produces AT MOST ONE task per source record. The unique index
 *    on (agency, rule, link.kind, link.id) makes `apply()` idempotent, so
 *    controllers can call it on every save without ever duplicating work.
 *  - Rules are per-tenant configurable (Agency.followupRules) and each one is
 *    also plan-gated: `tasks.automation` off ⇒ nothing is generated at all.
 *  - Nothing here throws into the caller. A follow-up failing must never break
 *    the booking/invoice write that triggered it.
 */
import Task from '../models/Task.js'
import User from '../models/User.js'
import Client from '../models/Client.js'
import { nextDue } from './paymentSchedule.js'

const DAY = 24 * 60 * 60 * 1000
const HOUR = 60 * 60 * 1000

/** Parse a 'YYYY-MM-DD' (or ISO/Date) into a Date at 10:00 local, or null. */
export function atDate(value, hour = 10) {
  if (!value) return null
  const d = value instanceof Date ? new Date(value) : new Date(String(value))
  if (Number.isNaN(d.getTime())) return null
  d.setHours(hour, 0, 0, 0)
  return d
}

const shift = (date, days) => (date ? new Date(date.getTime() + days * DAY) : null)
/** Never schedule into the past — a rule that "already happened" lands today. */
const notBefore = (date, floor = new Date()) => (date && date < floor ? new Date(floor.getTime() + HOUR) : date)

/**
 * The rule catalog. `offset` is in days relative to the rule's anchor date
 * (negative = before). Tenants can toggle each rule and tune its offset.
 */
/**
 * `offset` is always stored in DAYS and signed (negative = before the anchor).
 * `unit` + `direction` are presentation only: they let the UI show "4 hours
 * after the lead arriving" / "10 days before the travel date" without ever
 * putting a minus sign in front of a field whose label already says "before".
 */
export const FOLLOWUP_RULES = [
  {
    key: 'lead.first_contact',
    label: 'Call a new enquiry',
    desc: 'When a lead lands, schedule the first call.',
    anchor: 'the lead arrives',
    unit: 'hours',
    direction: 'after',
    stage: 'Leads',
    type: 'call',
    priority: 'high',
    offset: 0.17,               // ≈4 hours
    offsetUnit: 'days',
    defaultOn: true,
    feature: 'crm.followup',
  },
  {
    key: 'lead.stale',
    label: 'Rescue a cold lead',
    desc: 'Re-engage an enquiry that has had no movement.',
    anchor: 'the lead was last touched',
    unit: 'days',
    direction: 'after',
    stage: 'Leads',
    type: 'call',
    priority: 'normal',
    offset: 4,
    defaultOn: true,
    feature: 'tasks.stale_leads',
  },
  {
    key: 'quote.followup',
    label: 'Follow up on a sent quote',
    desc: 'Chase the client after a quotation goes out.',
    anchor: 'the quote is shared',
    unit: 'days',
    direction: 'after',
    stage: 'Quotes',
    type: 'whatsapp',
    priority: 'high',
    offset: 2,
    defaultOn: true,
    feature: 'quotations.followup',
  },
  {
    key: 'quote.last_call',
    label: 'Final nudge on a quote',
    desc: 'One last touch before a quote goes stale.',
    anchor: 'the quote is shared',
    unit: 'days',
    direction: 'after',
    stage: 'Quotes',
    type: 'call',
    priority: 'normal',
    offset: 6,
    defaultOn: false,
    feature: 'quotations.followup',
  },
  {
    key: 'booking.documents',
    label: 'Collect traveller documents',
    desc: 'Chase IDs, passports and photos once a trip is booked.',
    anchor: 'the booking is created',
    unit: 'days',
    direction: 'after',
    stage: 'Bookings',
    type: 'document',
    priority: 'normal',
    offset: 2,
    defaultOn: true,
    feature: 'crm.documents',
  },
  {
    key: 'booking.balance',
    label: 'Collect the balance',
    desc: 'Chase the outstanding amount before departure.',
    anchor: 'the travel date',
    unit: 'days',
    direction: 'before',
    stage: 'Bookings',
    type: 'payment',
    priority: 'high',
    offset: -10,
    defaultOn: true,
    feature: 'bookings.payments',
  },
  {
    key: 'booking.installment',
    label: 'Chase the next instalment',
    desc: "Remind the team before each due date on a confirmed trip's payment schedule.",
    anchor: "the instalment's due date",
    unit: 'days',
    direction: 'before',
    stage: 'Bookings',
    type: 'payment',
    priority: 'high',
    offset: -3,
    defaultOn: true,
    feature: 'bookings.payments',
  },
  {
    key: 'trip.predeparture',
    label: 'Pre-departure check',
    desc: 'Send the Travel Pass and confirm hotels & cabs.',
    anchor: 'the travel date',
    unit: 'days',
    direction: 'before',
    stage: 'Trips',
    type: 'ops',
    priority: 'high',
    offset: -3,
    defaultOn: true,
    feature: 'vouchers.view',
  },
  {
    key: 'trip.review',
    label: 'Ask for a testimonial',
    desc: 'Request a story once the travellers are back.',
    anchor: 'the trip ends',
    unit: 'days',
    direction: 'after',
    stage: 'Trips',
    type: 'review',
    priority: 'low',
    offset: 2,
    defaultOn: true,
    feature: 'reviews.collect',
  },
  {
    key: 'invoice.due',
    label: 'Payment due reminder',
    desc: 'Remind the client just before an invoice falls due.',
    anchor: 'the invoice due date',
    unit: 'days',
    direction: 'before',
    stage: 'Invoices',
    type: 'payment',
    priority: 'normal',
    offset: -2,
    defaultOn: true,
    feature: 'invoices.reminders',
  },
  {
    key: 'invoice.overdue',
    label: 'Overdue payment chase',
    desc: 'Escalate an invoice that has gone past its due date.',
    anchor: 'the invoice due date',
    unit: 'days',
    direction: 'after',
    stage: 'Invoices',
    type: 'payment',
    priority: 'high',
    offset: 1,
    defaultOn: true,
    feature: 'invoices.reminders',
  },
]

export const RULE_BY_KEY = Object.fromEntries(FOLLOWUP_RULES.map((r) => [r.key, r]))
export const RULE_KEYS = FOLLOWUP_RULES.map((r) => r.key)

/** The shipped default config — what a brand-new tenant starts with. */
export function defaultFollowupRules() {
  const map = {}
  for (const r of FOLLOWUP_RULES) map[r.key] = { enabled: r.defaultOn, offset: r.offset }
  return map
}

/** Merge a tenant's stored config over the defaults (unknown keys ignored). */
export function resolveRules(agency) {
  const stored = agency?.followupRules || {}
  const map = {}
  for (const r of FOLLOWUP_RULES) {
    const s = stored[r.key] || {}
    map[r.key] = {
      enabled: s.enabled === undefined ? r.defaultOn : !!s.enabled,
      offset: Number.isFinite(Number(s.offset)) ? Number(s.offset) : r.offset,
    }
  }
  return map
}

const featureOn = (agency, key) => agency?.features?.[key] !== false

/**
 * What is ACTUALLY running for this tenant, as opposed to what they've ticked.
 * A rule only fires when all four hold:
 *   1. the tenant has the follow-ups module and automation on their plan,
 *   2. the rule's own feature key is on (e.g. `invoices.reminders`),
 *   3. the tenant has switched the rule on, and
 *   4. it fits inside the `auto_rules` numeric cap.
 *
 * (4) is the reason this exists. Enforcing the cap only when someone toggles a
 * rule would leave it advisory: an agency moved from Pro down to a capped plan
 * would keep running every rule it had already enabled. Resolving it here, on
 * every evaluation, makes the number the admin sets actually mean something.
 * Rules fill the allowance in catalog order, so the earliest stage of the trip
 * flow keeps its automation when the cap bites.
 */
export function effectiveRules(agency) {
  const cfg = resolveRules(agency)
  const automationOn = featureOn(agency, 'tasks.view') && featureOn(agency, 'tasks.automation')
  const rawLimit = agency?.limits?.auto_rules
  const limit = rawLimit == null || rawLimit === -1 ? Infinity : rawLimit

  const out = {}
  let used = 0
  for (const rule of FOLLOWUP_RULES) {
    const wanted = cfg[rule.key].enabled
    const available = !rule.feature || featureOn(agency, rule.feature)
    let active = automationOn && available && wanted
    let cappedOut = false
    if (active && used >= limit) { active = false; cappedOut = true }
    if (active) used += 1
    out[rule.key] = { ...cfg[rule.key], available, active, cappedOut }
  }
  return out
}

/** How many rules are actually running (never more than the `auto_rules` cap). */
export function countActiveRules(agency) {
  return RULE_KEYS.filter((k) => effectiveRules(agency)[k].active).length
}

/** Is a rule live for this tenant right now? */
export function ruleActive(agency, key) {
  if (!RULE_BY_KEY[key]) return false
  return effectiveRules(agency)[key].active
}

/**
 * Resolve an assignee name to a real, active teammate. Anything that isn't one
 * (the agency's own name, a departed staffer) yields null and the task lands
 * unclaimed rather than being addressed to nobody.
 */
async function resolveAssignee(agencyId, name) {
  if (!name) return null
  return User.findOne({ agency: agencyId, name, status: 'Active' }).select('name').catch(() => null)
}

/** Who owns the lead behind a package? That's who should chase the quote. */
async function assigneeForPackage(agencyId, pkg) {
  if (pkg.assignee) return pkg.assignee
  if (!pkg.client) return ''
  const client = await Client.findOne({ _id: pkg.client, agency: agencyId }).select('query').catch(() => null)
  return client?.query?.assignee || ''
}

/**
 * Create (or refresh) the auto task for one rule + source record.
 * Returns the task, or null when the rule is off / has no usable date.
 *
 * `spec`: { rule, agency, anchor, link, title, notes, assigneeName, renew }
 *
 * `renew` is for recurring milestones (a payment schedule's next instalment):
 * once the settled task's anchor has moved on, the same row is reopened and
 * re-pointed instead of being left closed forever behind the unique index.
 */
async function apply(agency, spec) {
  const { rule: key, anchor, link, title, notes, assigneeName, renew } = spec
  if (!ruleActive(agency, key)) return null
  const rule = RULE_BY_KEY[key]
  const cfg = resolveRules(agency)[key]

  const anchorDate = atDate(anchor)
  if (!anchorDate) return null
  const dueAt = notBefore(shift(anchorDate, cfg.offset))
  if (!dueAt) return null

  const existing = await Task.findOne({
    agency: agency._id, auto: true, rule: key, 'link.kind': link?.kind, 'link.id': link?.id,
  })

  if (existing) {
    // A settled task stays settled — only keep an open one in sync with its
    // source. The exception is a `renew` rule whose anchor has since moved:
    // that's the next occurrence, so the row is reopened on the new date.
    if (existing.status !== 'open') {
      const moved = Math.abs(existing.dueAt.getTime() - dueAt.getTime()) > HOUR
      if (!renew || !moved) return existing
      existing.status = 'open'
      existing.completedAt = null
      existing.completedByName = ''
      existing.outcome = ''
      existing.snoozeCount = 0
      existing.dueAt = dueAt
      if (title) existing.title = title
      if (notes !== undefined) existing.notes = notes
      if (link) existing.link = link
      await existing.save()
      return existing
    }
    if (Math.abs(existing.dueAt.getTime() - dueAt.getTime()) > HOUR && !existing.snoozeCount) {
      existing.dueAt = dueAt
    }
    if (title) existing.title = title
    if (notes !== undefined) existing.notes = notes
    if (link) existing.link = link
    await existing.save()
    return existing
  }

  const user = await resolveAssignee(agency._id, assigneeName)
  return Task.create({
    agency: agency._id,
    title,
    notes,
    type: rule.type,
    priority: rule.priority,
    dueAt,
    assignee: user?._id || null,
    assigneeName: user?.name || '',
    link,
    auto: true,
    rule: key,
    createdByName: 'Wandra automation',
  })
}

/** Close out auto tasks for a record once the action no longer makes sense. */
async function cancelAuto(agencyId, { kind, id }, rules) {
  if (!id) return
  await Task.updateMany(
    { agency: agencyId, auto: true, status: 'open', 'link.kind': kind, 'link.id': id, ...(rules ? { rule: { $in: rules } } : {}) },
    { $set: { status: 'cancelled', completedAt: new Date(), completedByName: 'Wandra automation', outcome: 'No longer applicable' } },
  )
}

/* ────────────────────────────────────────────────────────────────
   Milestone hooks — called from the CRM controllers. Each swallows
   its own errors: a follow-up must never break the business write.
   ──────────────────────────────────────────────────────────────── */

const guard = (fn) => async (...args) => { try { return await fn(...args) } catch { return null } }

/** A lead was created or updated. */
export const onClient = guard(async (agency, client) => {
  const link = { kind: 'client', id: client._id, code: client.code, label: client.name }
  const assignee = client.query?.assignee
  const converted = ['Converted', 'On Trip', 'Completed'].includes(client.tripStatus)

  if (converted) {
    await cancelAuto(agency._id, link, ['lead.first_contact', 'lead.stale'])
    return
  }
  await apply(agency, {
    rule: 'lead.first_contact', anchor: client.createdAt || new Date(), link, assigneeName: assignee,
    title: `Call ${client.name} — new enquiry`,
    notes: [client.interest, client.query?.fromCity && `from ${client.query.fromCity}`, client.source && `via ${client.source}`]
      .filter(Boolean).join(' · '),
  })
})

/** Nightly-style sweep: leads sitting untouched with nothing scheduled. */
export const sweepStaleLeads = guard(async (agency, clients) => {
  if (!ruleActive(agency, 'lead.stale')) return
  const { offset } = resolveRules(agency)['lead.stale']
  const cutoff = Date.now() - Math.max(1, offset) * DAY
  const open = ['New Query', 'In Progress']
  for (const c of clients) {
    if (!open.includes(c.tripStatus)) continue
    const touched = new Date(c.updatedAt || c.createdAt || 0).getTime()
    if (touched > cutoff) continue
    const link = { kind: 'client', id: c._id, code: c.code, label: c.name }
    const pending = await Task.countDocuments({ agency: agency._id, status: 'open', 'link.kind': 'client', 'link.id': c._id })
    if (pending) continue
    await apply(agency, {
      rule: 'lead.stale', anchor: new Date(), link, assigneeName: c.query?.assignee,
      title: `Re-engage ${c.name} — no movement in ${Math.max(1, offset)} days`,
      notes: `Still at “${c.tripStatus}”. Worth one more touch before writing it off.`,
    })
  }
})

/** A quotation went out (package status → Quoted / Sent). */
export const onQuoteSent = guard(async (agency, pkg) => {
  const link = { kind: 'package', id: pkg._id, code: pkg.code, label: pkg.clientName || pkg.destination }
  const who = pkg.clientName || 'the client'
  const owner = await assigneeForPackage(agency._id, pkg)
  for (const rule of ['quote.followup', 'quote.last_call']) {
    await apply(agency, {
      rule, anchor: new Date(), link, assigneeName: owner,
      title: rule === 'quote.followup'
        ? `Follow up with ${who} on quote ${pkg.code}`
        : `Final nudge — quote ${pkg.code} for ${who}`,
      notes: `${pkg.destination || 'Trip'} · ${pkg.nights || 0}N/${pkg.days || 0}D${pkg.startDate ? ` · travel ${pkg.startDate}` : ''}`,
    })
  }
})

/** A quote is no longer chaseable (booked, cancelled or deleted). */
export const onQuoteClosed = guard(async (agency, pkg) => {
  await cancelAuto(agency._id, { kind: 'package', id: pkg._id }, ['quote.followup', 'quote.last_call'])
})

/** A booking was created, paid into, or its trip dates moved. */
export const onBooking = guard(async (agency, booking, pkg) => {
  const link = { kind: 'booking', id: booking._id, code: booking.code, label: booking.clientName }
  if (booking.status === 'Cancelled') {
    await cancelAuto(agency._id, link)
    return
  }
  const owner = pkg ? await assigneeForPackage(agency._id, pkg) : ''
  const balance = Math.max(0, (booking.value || 0) - (booking.paid || 0))
  const who = booking.clientName || 'the client'
  const travel = booking.travelDate
  const nights = pkg?.nights || 0

  await apply(agency, {
    rule: 'booking.documents', anchor: booking.createdAt || new Date(), link, assigneeName: owner,
    title: `Collect traveller documents — ${who}`,
    notes: 'IDs / passports, photos and any visa paperwork for every traveller.',
  })

  if (balance > 0 && travel) {
    await apply(agency, {
      rule: 'booking.balance', anchor: travel, link, assigneeName: owner,
      title: `Collect balance for ${who} · ${booking.code}`,
      notes: `Outstanding on booking ${booking.code}. Trip starts ${travel}.`,
    })
  } else {
    await cancelAuto(agency._id, link, ['booking.balance'])
  }

  // the payment plan chases itself: one live task for the NEXT unpaid
  // instalment, which rolls forward on its own each time a row is settled
  const due = nextDue(booking.schedule)
  if (due?.dueDate && balance > 0) {
    await apply(agency, {
      rule: 'booking.installment', anchor: due.dueDate, link, assigneeName: owner, renew: true,
      title: `${due.label || 'Instalment'} due — ${who} · ${booking.code}`,
      notes: `₹${Number(due.amount || 0).toLocaleString('en-IN')} due on ${due.dueDate}. Balance on this booking: ₹${balance.toLocaleString('en-IN')}.`,
    })
  } else {
    await cancelAuto(agency._id, link, ['booking.installment'])
  }

  if (travel) {
    await apply(agency, {
      rule: 'trip.predeparture', anchor: travel, link, assigneeName: owner,
      title: `Pre-departure check — ${who}`,
      notes: 'Send the Travel Pass, reconfirm hotels & cabs, share the driver details.',
    })
    const ends = shift(atDate(travel), Math.max(0, nights))
    await apply(agency, {
      rule: 'trip.review', anchor: ends, link, assigneeName: owner,
      title: `Ask ${who} for a testimonial`,
      notes: 'Send the story link while the trip is still fresh.',
    })
  }
})

/** An invoice was raised or paid into. */
export const onInvoice = guard(async (agency, invoice) => {
  const link = { kind: 'invoice', id: invoice._id, code: invoice.code, label: invoice.clientName }
  const settled = ['Paid', 'Cancelled'].includes(invoice.status)
  if (settled || !invoice.dueDate) {
    await cancelAuto(agency._id, link, ['invoice.due', 'invoice.overdue'])
    return
  }
  const who = invoice.clientName || 'the client'
  // the pre-due nudge is pointless once the date has passed — go straight to
  // the overdue chase instead of stacking two reminders on the same day
  const dueDate = atDate(invoice.dueDate)
  if (dueDate && dueDate > new Date()) {
    await apply(agency, {
      rule: 'invoice.due', anchor: invoice.dueDate, link,
      title: `Payment due — ${invoice.code} · ${who}`,
      notes: `Invoice ${invoice.code} falls due on ${invoice.dueDate}.`,
    })
  } else {
    await cancelAuto(agency._id, link, ['invoice.due'])
  }
  await apply(agency, {
    rule: 'invoice.overdue', anchor: invoice.dueDate, link,
    title: `Overdue — chase ${invoice.code} · ${who}`,
    notes: `Invoice ${invoice.code} was due ${invoice.dueDate} and is still unpaid.`,
  })
})

/** A source record vanished — drop anything still pointing at it. */
export const onRecordDeleted = guard(async (agencyId, kind, id) => {
  await Task.deleteMany({ agency: agencyId, auto: true, 'link.kind': kind, 'link.id': id })
})

export default {
  FOLLOWUP_RULES, RULE_BY_KEY, RULE_KEYS, defaultFollowupRules, resolveRules,
  effectiveRules, ruleActive, countActiveRules, onClient, onQuoteSent, onQuoteClosed, onBooking,
  onInvoice, onRecordDeleted, sweepStaleLeads,
}
