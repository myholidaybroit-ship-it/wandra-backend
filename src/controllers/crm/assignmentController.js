import { asyncHandler } from '../../utils/asyncHandler.js'
import { ApiError } from '../../utils/ApiError.js'
import AssignmentConfig from '../../models/AssignmentConfig.js'
import User from '../../models/User.js'

async function getConfig(agencyId) {
  let cfg = await AssignmentConfig.findOne({ agency: agencyId })
  if (!cfg) cfg = await AssignmentConfig.create({ agency: agencyId })
  return cfg
}

async function activeMemberNames(agencyId, requested) {
  const names = [...new Set((Array.isArray(requested) ? requested : []).map((name) => String(name).trim()).filter(Boolean))]
  if (!names.length) return []
  const active = await User.find({ agency: agencyId, status: 'Active', name: { $in: names } }).select('name')
  const allowed = new Set(active.map((user) => user.name))
  const invalid = names.filter((name) => !allowed.has(name))
  if (invalid.length) throw ApiError.badRequest(`Assignment members must be active agency users: ${invalid.join(', ')}`)
  return names
}

async function rulePatch(agencyId, body = {}) {
  const out = {}
  if (body.name !== undefined) out.name = String(body.name || '').trim().slice(0, 120) || 'New rule'
  if (body.enabled !== undefined) out.enabled = !!body.enabled
  if (body.field !== undefined) {
    if (!['destination', 'source', 'city'].includes(body.field)) throw ApiError.badRequest('Invalid assignment field')
    out.field = body.field
  }
  if (body.values !== undefined) out.values = [...new Set((Array.isArray(body.values) ? body.values : []).map((value) => String(value).trim()).filter(Boolean))].slice(0, 100)
  if (body.members !== undefined) { out.members = await activeMemberNames(agencyId, body.members); out.next = 0 }
  return out
}

/** GET /api/assignment */
export const get = asyncHandler(async (req, res) => {
  res.json(await getConfig(req.agencyId))
})

/** PATCH /api/assignment  { enabled, fallback } */
export const update = asyncHandler(async (req, res) => {
  const cfg = await getConfig(req.agencyId)
  if (req.body.enabled != null) cfg.enabled = !!req.body.enabled
  if (req.body.fallback) {
    const mode = req.body.fallback.mode ?? cfg.fallback?.mode
    if (!['all', 'members', 'unassigned'].includes(mode)) throw ApiError.badRequest('Invalid fallback mode')
    const members = req.body.fallback.members === undefined
      ? (cfg.fallback?.members || []) : await activeMemberNames(req.agencyId, req.body.fallback.members)
    cfg.fallback = { mode, members, next: req.body.fallback.members === undefined ? (cfg.fallback?.next || 0) : 0 }
  }
  if (req.body.rules !== undefined) {
    if (!Array.isArray(req.body.rules)) throw ApiError.badRequest('Rules must be an ordered list')
    const existing = new Map(cfg.rules.map((rule) => [String(rule._id), rule.toObject()]))
    const ids = req.body.rules.map((rule) => String(rule.id || rule._id || ''))
    if (ids.length !== existing.size || new Set(ids).size !== existing.size || ids.some((id) => !existing.has(id))) {
      throw ApiError.badRequest('Rule order must include every existing rule exactly once')
    }
    cfg.rules = ids.map((id) => existing.get(id))
    cfg.markModified('rules')
  }
  await cfg.save()
  res.json(cfg)
})

/** POST /api/assignment/rules */
export const addRule = asyncHandler(async (req, res) => {
  const cfg = await getConfig(req.agencyId)
  cfg.rules.push({ name: 'New rule', enabled: true, field: 'destination', values: [], members: [], next: 0, ...(await rulePatch(req.agencyId, req.body)) })
  await cfg.save()
  res.status(201).json(cfg)
})

/** PATCH /api/assignment/rules/:ruleId */
export const updateRule = asyncHandler(async (req, res) => {
  const cfg = await getConfig(req.agencyId)
  const rule = cfg.rules.id(req.params.ruleId)
  if (!rule) throw ApiError.notFound('Rule not found')
  Object.assign(rule, await rulePatch(req.agencyId, req.body))
  await cfg.save()
  res.json(cfg)
})

/** DELETE /api/assignment/rules/:ruleId */
export const removeRule = asyncHandler(async (req, res) => {
  const cfg = await getConfig(req.agencyId)
  if (!cfg.rules.id(req.params.ruleId)) throw ApiError.notFound('Rule not found')
  cfg.rules.pull(req.params.ruleId)
  await cfg.save()
  res.json(cfg)
})
