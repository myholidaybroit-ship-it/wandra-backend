import { asyncHandler } from '../../utils/asyncHandler.js'
import { ApiError } from '../../utils/ApiError.js'
import Agency from '../../models/Agency.js'
import User from '../../models/User.js'
import AssignmentConfig from '../../models/AssignmentConfig.js'
import Client from '../../models/Client.js'
import Role from '../../models/Role.js'

/**
 * Per-agency CRM users, managed by the Wandra team. The CRM only lists them —
 * every user is a paid seat (₹999/user/month), so agencies request changes
 * through Help & Support and the operations team executes them here.
 * Ported from the old CRM userController: rename cascades to assignment
 * rotations + lead assignees, and the Owner account is protected.
 */

const assertAgency = async (id) => {
  const agency = await Agency.findById(id)
  if (!agency) throw ApiError.notFound('Agency not found')
  return agency
}

/** GET /api/admin/agencies/:id/users */
export const list = asyncHandler(async (req, res) => {
  await assertAgency(req.params.id)
  const items = await User.find({ agency: req.params.id }).sort('-createdAt')
  res.json({ items, total: items.length })
})

/** POST /api/admin/agencies/:id/users — a new paid seat. */
export const create = asyncHandler(async (req, res) => {
  const agency = await assertAgency(req.params.id)
  const { name, email, role, phone, department, designation, password } = req.body
  if (!name || !email) throw ApiError.badRequest('Name and email are required')
  if (!password || String(password).length < 8) throw ApiError.badRequest('Password must be at least 8 characters')
  const exists = await User.findOne({ email: String(email).toLowerCase() })
  if (exists) throw ApiError.conflict('A user with this email already exists')
  const roleDoc = await Role.findOne({ agency: req.params.id, name: role || 'Sales' })
  if (!roleDoc) throw ApiError.badRequest('Choose a role that exists for this agency')
  const seatLimit = agency.limits?.team
  if (seatLimit !== -1) {
    if (!Number.isInteger(Number(seatLimit)) || Number(seatLimit) < 0) throw ApiError.paymentRequired('A valid team-seat limit is not configured')
    const used = await User.countDocuments({ agency: req.params.id })
    if (used >= Number(seatLimit)) throw ApiError.paymentRequired(`This agency has reached its team-seat limit (${seatLimit})`)
  }
  const user = new User({
    agency: req.params.id, name, email, role: role || 'Sales', phone, department, designation,
    status: 'Active',
  })
  await user.setPassword(password)
  await user.save()
  res.status(201).json(user)
})

/** PATCH /api/admin/agencies/:id/users/:userId — renaming cascades to rotations + lead assignees. */
export const update = asyncHandler(async (req, res) => {
  const user = await User.findOne({ _id: req.params.userId, agency: req.params.id }).select('+sessionVersion')
  if (!user) throw ApiError.notFound('User not found')
  const prevName = user.name
  const patch = { ...req.body }
  delete patch.agency; delete patch.passwordHash; delete patch.id
  if (user.designation === 'Owner') {
    // the owner stays the Admin-role, always-active account
    delete patch.role; delete patch.designation
    if (patch.status && patch.status !== 'Active') throw ApiError.badRequest('The Owner account is always active')
  }
  if (patch.email) {
    patch.email = String(patch.email).trim().toLowerCase()
    const duplicate = await User.exists({ email: patch.email, _id: { $ne: user._id } })
    if (duplicate) throw ApiError.conflict('A user with this email already exists')
  }
  if (patch.role && !(await Role.exists({ agency: req.params.id, name: patch.role }))) {
    throw ApiError.badRequest('Choose a role that exists for this agency')
  }
  if (patch.password) {
    if (String(patch.password).length < 8) throw ApiError.badRequest('Password must be at least 8 characters')
    await user.setPassword(patch.password)
    user.sessionVersion = (user.sessionVersion || 0) + 1
    delete patch.password
  }
  Object.assign(user, patch)
  await user.save()

  if (patch.name && patch.name !== prevName) {
    const from = prevName, to = patch.name
    const cfg = await AssignmentConfig.findOne({ agency: req.params.id })
    if (cfg) {
      cfg.rules.forEach((r) => { r.members = r.members.map((m) => (m === from ? to : m)) })
      if (cfg.fallback) cfg.fallback.members = (cfg.fallback.members || []).map((m) => (m === from ? to : m))
      await cfg.save()
    }
    await Client.updateMany({ agency: req.params.id, 'query.assignee': from }, { $set: { 'query.assignee': to } })
  }
  res.json(user)
})

/** DELETE /api/admin/agencies/:id/users/:userId — Owner cannot be removed; drops them from rotations. */
export const remove = asyncHandler(async (req, res) => {
  const user = await User.findOne({ _id: req.params.userId, agency: req.params.id })
  if (!user) throw ApiError.notFound('User not found')
  if (user.designation === 'Owner') throw ApiError.badRequest('The Owner account cannot be deleted')
  await user.deleteOne()
  const cfg = await AssignmentConfig.findOne({ agency: req.params.id })
  if (cfg) {
    cfg.rules.forEach((r) => {
      if (r.members.includes(user.name)) { r.members = r.members.filter((m) => m !== user.name); r.next = 0 }
    })
    if (cfg.fallback) { cfg.fallback.members = (cfg.fallback.members || []).filter((m) => m !== user.name); cfg.fallback.next = 0 }
    await cfg.save()
  }
  res.json({ ok: true, id: req.params.userId })
})
