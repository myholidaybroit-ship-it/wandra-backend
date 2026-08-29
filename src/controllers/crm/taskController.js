import { asyncHandler } from '../../utils/asyncHandler.js'
import { ApiError } from '../../utils/ApiError.js'
import Task, { TASK_TYPES, TASK_LINK_KINDS, TASK_PRIORITIES } from '../../models/Task.js'
import Client from '../../models/Client.js'
import Agency from '../../models/Agency.js'
import User from '../../models/User.js'
import { hasPerm } from '../../services/permissions.js'
import {
  FOLLOWUP_RULES, RULE_KEYS, resolveRules, countActiveRules, effectiveRules,
  defaultFollowupRules, sweepStaleLeads, ruleActive,
} from '../../services/followups.js'

const DAY = 24 * 60 * 60 * 1000
const endOfToday = () => { const d = new Date(); d.setHours(23, 59, 59, 999); return d }
const startOfToday = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d }

/**
 * Can this user see the whole team's queue? Gated by BOTH the plan feature
 * (`tasks.team_board`) and the role permission (`tasksTeam`). Admin roles pass
 * the permission half, but a Free-plan agency still only sees its own.
 */
const canSeeTeam = (req) =>
  req.agency?.features?.['tasks.team_board'] !== false && hasPerm(req.role, 'tasksTeam')

const canAssign = (req) =>
  req.agency?.features?.['tasks.assign'] !== false && hasPerm(req.role, 'tasksTeam')

/**
 * Restrict a query to the caller's own follow-ups unless they can see the
 * team's. Unassigned follow-ups stay visible to everyone on purpose: some
 * automated chases (an overdue invoice, say) have no natural owner, and a task
 * nobody can see is a task nobody does. They form a shared pool that anyone can
 * pick up; anything with an owner belongs to that owner alone.
 */
function scopeToViewer(req, query) {
  if (canSeeTeam(req)) return query
  const mine = [
    { assignee: req.user._id },
    { assigneeName: req.user.name },
    { assignee: null, assigneeName: { $in: [null, ''] } },   // the unclaimed pool
  ]
  // keep any $or the caller already built (search) intact
  return query.$or ? { ...query, $and: [...(query.$and || []), { $or: query.$or }, { $or: mine }], $or: undefined } : { ...query, $or: mine }
}

/** Bucket a task by its due date relative to now. */
function bucketOf(task, now = new Date()) {
  if (task.status === 'done') return 'done'
  if (task.status === 'cancelled') return 'cancelled'
  if (task.dueAt <= now) return 'overdue'
  if (task.dueAt <= endOfToday()) return 'today'
  if (task.dueAt <= new Date(startOfToday().getTime() + 7 * DAY)) return 'week'
  return 'later'
}

const shape = (t) => ({ ...t.toJSON(), bucket: bucketOf(t) })

/**
 * GET /api/tasks  (?bucket=&status=&type=&assignee=&link=&linkId=&q=)
 * Also runs the cheap stale-lead sweep so cold leads surface without a cron.
 */
export const list = asyncHandler(async (req, res) => {
  if (ruleActive(req.agency, 'lead.stale')) {
    const clients = await Client.find({ agency: req.agencyId, tripStatus: { $in: ['New Query', 'In Progress'] } })
      .select('name code tripStatus query updatedAt createdAt').limit(300)
    await sweepStaleLeads(req.agency, clients)
  }

  const q = { agency: req.agencyId }
  if (req.query.status) q.status = req.query.status
  else q.status = { $ne: 'cancelled' }
  if (req.query.type) q.type = req.query.type
  if (req.query.rule) q.rule = req.query.rule
  if (req.query.linkKind) q['link.kind'] = req.query.linkKind
  if (req.query.linkId) q['link.id'] = req.query.linkId
  if (req.query.assignee && canSeeTeam(req)) q.assigneeName = req.query.assignee
  if (req.query.q) {
    const rx = new RegExp(String(req.query.q).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
    q.$and = [{ $or: [{ title: rx }, { notes: rx }, { 'link.label': rx }, { 'link.code': rx }] }]
  }

  const items = await Task.find(scopeToViewer(req, q)).sort({ status: 1, dueAt: 1 }).limit(1000)
  res.json({ items: items.map(shape), total: items.length, scope: canSeeTeam(req) ? 'team' : 'mine' })
})

/** GET /api/tasks/summary — the counts behind the bell, the nav badge and the dashboard card. */
export const summary = asyncHandler(async (req, res) => {
  const base = scopeToViewer(req, { agency: req.agencyId, status: 'open' })
  const now = new Date()
  const [overdue, today, week, total, doneToday] = await Promise.all([
    Task.countDocuments({ ...base, dueAt: { $lt: now } }),
    Task.countDocuments({ ...base, dueAt: { $gte: now, $lte: endOfToday() } }),
    Task.countDocuments({ ...base, dueAt: { $gt: endOfToday(), $lte: new Date(startOfToday().getTime() + 7 * DAY) } }),
    Task.countDocuments(base),
    Task.countDocuments(scopeToViewer(req, { agency: req.agencyId, status: 'done', completedAt: { $gte: startOfToday() } })),
  ])
  const next = await Task.find(base).sort({ dueAt: 1 }).limit(5)
  res.json({ overdue, today, week, total, doneToday, due: overdue + today, next: next.map(shape), scope: canSeeTeam(req) ? 'team' : 'mine' })
})

/** Validate + normalise a create/update payload. */
async function sanitize(req, body, { creating = false } = {}) {
  const out = {}
  if (body.title !== undefined) {
    const title = String(body.title || '').trim()
    if (!title) throw ApiError.badRequest('Give the follow-up a title')
    out.title = title.slice(0, 300)
  }
  if (creating && out.title === undefined) throw ApiError.badRequest('Give the follow-up a title')

  if (body.notes !== undefined) out.notes = String(body.notes || '').slice(0, 4000)
  if (body.type !== undefined) {
    if (!TASK_TYPES.includes(body.type)) throw ApiError.badRequest('Unknown follow-up type')
    out.type = body.type
  }
  if (body.priority !== undefined) {
    if (!TASK_PRIORITIES.includes(body.priority)) throw ApiError.badRequest('Unknown priority')
    out.priority = body.priority
  }
  if (body.dueAt !== undefined) {
    const d = new Date(body.dueAt)
    if (Number.isNaN(d.getTime())) throw ApiError.badRequest('Pick a valid due date')
    out.dueAt = d
  }
  if (creating && out.dueAt === undefined) throw ApiError.badRequest('Pick a due date')

  if (body.link !== undefined) {
    const l = body.link
    if (!l || !l.kind) out.link = null
    else {
      if (!TASK_LINK_KINDS.includes(l.kind)) throw ApiError.badRequest('Unknown link type')
      if (req.agency.features?.['tasks.linked'] === false) throw ApiError.paymentRequired('Linked follow-ups are not enabled on your plan.')
      out.link = { kind: l.kind, id: l.id || null, code: l.code || '', label: l.label || '' }
    }
  }

  // Assigning to somebody else needs both the plan feature and the role permission.
  if (body.assigneeName !== undefined) {
    const name = String(body.assigneeName || '').trim()
    if (name && name !== req.user.name && !canAssign(req)) {
      throw ApiError.forbidden('You can only take follow-ups for yourself — ask an admin to assign work to others.')
    }
    const user = name ? await User.findOne({ agency: req.agencyId, name }).select('name') : null
    out.assigneeName = user?.name || name
    out.assignee = user?._id || null
  }
  return out
}

/** POST /api/tasks */
export const create = asyncHandler(async (req, res) => {
  if (req.agency.features?.['tasks.create'] === false) {
    throw ApiError.paymentRequired('Creating follow-ups is not enabled on your plan.')
  }
  const data = await sanitize(req, req.body, { creating: true })
  if (data.assigneeName === undefined) {
    data.assignee = req.user._id
    data.assigneeName = req.user.name
  }
  const task = await Task.create({
    ...data, agency: req.agencyId, auto: false, status: 'open', createdByName: req.user.name,
  })
  res.status(201).json(shape(task))
})

const findOwn = async (req) => {
  const task = await Task.findOne(scopeToViewer(req, { _id: req.params.id, agency: req.agencyId }))
  if (!task) throw ApiError.notFound('Follow-up not found')
  return task
}

/** PATCH /api/tasks/:id */
export const update = asyncHandler(async (req, res) => {
  const task = await findOwn(req)
  const data = await sanitize(req, req.body)
  // an auto task keeps its own dates unless the user deliberately reschedules
  Object.assign(task, data)
  if (data.dueAt && task.auto && !task.originalDueAt) task.originalDueAt = task.dueAt
  await task.save()
  res.json(shape(task))
})

/** POST /api/tasks/:id/complete  { outcome? } */
export const complete = asyncHandler(async (req, res) => {
  const task = await findOwn(req)
  task.status = 'done'
  task.completedAt = new Date()
  task.completedByName = req.user.name
  if (req.body.outcome !== undefined) task.outcome = String(req.body.outcome || '').slice(0, 2000)
  await task.save()
  res.json(shape(task))
})

/** POST /api/tasks/:id/reopen */
export const reopen = asyncHandler(async (req, res) => {
  const task = await findOwn(req)
  task.status = 'open'
  task.completedAt = null
  task.completedByName = ''
  await task.save()
  res.json(shape(task))
})

/** POST /api/tasks/:id/snooze  { days? , until? } */
export const snooze = asyncHandler(async (req, res) => {
  if (req.agency.features?.['tasks.snooze'] === false) {
    throw ApiError.paymentRequired('Snoozing follow-ups is not enabled on your plan.')
  }
  const task = await findOwn(req)
  if (task.status !== 'open') throw ApiError.badRequest('Only an open follow-up can be snoozed')

  let next
  if (req.body.until) {
    next = new Date(req.body.until)
    if (Number.isNaN(next.getTime())) throw ApiError.badRequest('Pick a valid date')
  } else {
    const days = Number(req.body.days)
    if (!Number.isFinite(days) || days <= 0 || days > 365) throw ApiError.badRequest('Snooze between 1 and 365 days')
    const from = task.dueAt > new Date() ? task.dueAt : new Date()
    next = new Date(from.getTime() + days * DAY)
  }
  if (!task.originalDueAt) task.originalDueAt = task.dueAt
  task.dueAt = next
  task.snoozeCount = (task.snoozeCount || 0) + 1
  await task.save()
  res.json(shape(task))
})

/** DELETE /api/tasks/:id */
export const remove = asyncHandler(async (req, res) => {
  const task = await findOwn(req)
  await task.deleteOne()
  res.json({ ok: true, id: req.params.id })
})

/* ── automation rules (tenant config) ─────────────────────────── */

/** GET /api/tasks/rules — the catalog + this tenant's config + its usage vs the plan cap. */
export const getRules = asyncHandler(async (req, res) => {
  // `rules` is what the tenant has ticked; each entry also carries `active` —
  // whether it is actually running once the plan gates and the numeric cap are
  // applied — so the UI can show "on, but over your limit" honestly.
  const effective = effectiveRules(req.agency)
  const limit = req.agency.limits?.auto_rules
  res.json({
    catalog: FOLLOWUP_RULES.map((r) => ({
      key: r.key, label: r.label, desc: r.desc, anchor: r.anchor, stage: r.stage,
      unit: r.unit, direction: r.direction,
      type: r.type, priority: r.priority, defaultOffset: r.offset, feature: r.feature,
      available: effective[r.key].available,
    })),
    rules: effective,
    active: countActiveRules(req.agency),
    limit: limit == null ? -1 : limit,
    automationEnabled: req.agency.features?.['tasks.automation'] !== false,
  })
})

/** PATCH /api/tasks/rules  { key, enabled?, offset? } — enforces the `auto_rules` cap. */
export const updateRules = asyncHandler(async (req, res) => {
  if (req.agency.features?.['tasks.automation'] === false) {
    throw ApiError.paymentRequired('Follow-up automation is not enabled on your plan.')
  }
  const { key } = req.body
  if (!RULE_KEYS.includes(key)) throw ApiError.badRequest('Unknown follow-up rule')

  const current = { ...defaultFollowupRules(), ...resolveRules(req.agency) }
  const next = { ...current[key] }
  if (req.body.enabled !== undefined) next.enabled = !!req.body.enabled
  if (req.body.offset !== undefined) {
    const off = Number(req.body.offset)
    if (!Number.isFinite(off) || Math.abs(off) > 365) throw ApiError.badRequest('Offset must be within 365 days')
    next.offset = off
  }

  const merged = { ...current, [key]: next }
  // Reject the toggle up front with a clear message rather than silently letting
  // it be capped out by `effectiveRules` and look broken.
  const wantedCount = RULE_KEYS.filter((k) => merged[k].enabled).length
  const limit = req.agency.limits?.auto_rules
  if (limit != null && limit !== -1 && wantedCount > limit && next.enabled) {
    throw ApiError.paymentRequired(`Your plan allows ${limit} active follow-up rule${limit === 1 ? '' : 's'}. Turn one off, or upgrade for unlimited automation.`)
  }

  const agency = await Agency.findByIdAndUpdate(req.agencyId, { $set: { followupRules: merged } }, { new: true })
  req.agency = agency
  res.json({ rules: effectiveRules(agency), active: countActiveRules(agency), limit: limit == null ? -1 : limit })
})
