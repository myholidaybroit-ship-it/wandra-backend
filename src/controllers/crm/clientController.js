import { asyncHandler } from '../../utils/asyncHandler.js'
import { ApiError } from '../../utils/ApiError.js'
import { clientCode } from '../../utils/codes.js'
import Client from '../../models/Client.js'
import User from '../../models/User.js'
import AssignmentConfig from '../../models/AssignmentConfig.js'
import { runAssignment } from '../../services/assignment.js'
import { uploadIfDataUrl } from '../../services/storage.js'
import { onClient, onRecordDeleted } from '../../services/followups.js'

const AUTO = '__auto__'
const requireClientFieldFeatures = (agency, data = {}) => {
  const checks = [
    [data.tripStatus !== undefined, 'crm.pipeline'],
    [data.source !== undefined, 'crm.source_tracking'],
    [data.tags !== undefined, 'crm.tags'],
    [data.note !== undefined || data.query?.comments !== undefined, 'crm.notes'],
  ]
  for (const [present, feature] of checks) {
    if (present && agency.features?.[feature] !== true) throw ApiError.paymentRequired(`This feature (${feature}) is not enabled on your plan.`)
  }
}

/** GET /api/clients  (?q=&tripStatus=&source=) */
export const list = asyncHandler(async (req, res) => {
  const q = { agency: req.agencyId }
  if (req.query.tripStatus) q.tripStatus = req.query.tripStatus
  if (req.query.source) q.source = req.query.source
  if (req.query.q) {
    const rx = new RegExp(String(req.query.q).trim(), 'i')
    q.$or = [{ name: rx }, { code: rx }, { phone: rx }, { email: rx }, { interest: rx }]
  }
  const items = await Client.find(q).sort('-createdAt')
  res.json({ items, total: items.length })
})

/** GET /api/clients/:id */
export const getOne = asyncHandler(async (req, res) => {
  const client = await Client.findOne({ _id: req.params.id, agency: req.agencyId })
  if (!client) throw ApiError.notFound('Client not found')
  res.json(client)
})

/**
 * POST /api/clients — create a lead/client. If no assignee (or '__auto__'),
 * run the tenant's lead-assignment rules (round robin) to pick one.
 */
export const create = asyncHandler(async (req, res) => {
  const data = { ...req.body }
  requireClientFieldFeatures(req.agency, data)
  const code = await clientCode(req.agencyId)

  const query = data.query || {}
  if (!query.assignee || query.assignee === AUTO) {
    const assignmentEnabled = req.agency.features?.['team.lead_assignment'] === true
      && req.agency.features?.['team.round_robin'] === true
    if (assignmentEnabled) {
      const [cfg, activeUsers] = await Promise.all([
        AssignmentConfig.findOne({ agency: req.agencyId }),
        User.find({ agency: req.agencyId, status: 'Active' }).select('name'),
      ])
      const activeNames = activeUsers.map((u) => u.name)
      const { assignee, via } = runAssignment(cfg, activeNames, data)
      query.assignee = assignee
      query.assignedVia = via
      if (cfg) await cfg.save() // persist rotation pointers
    } else {
      query.assignee = ''
      query.assignedVia = ''
    }
  }

  const client = await Client.create({
    ...data,
    agency: req.agencyId,
    code,
    tripStatus: data.tripStatus || 'New Query',
    query,
  })
  // milestone: a new enquiry schedules its first call for whoever owns it
  await onClient(req.agency, client)
  res.status(201).json(client)
})

/** PATCH /api/clients/:id */
export const update = asyncHandler(async (req, res) => {
  const patch = { ...req.body }
  requireClientFieldFeatures(req.agency, patch)
  delete patch.agency; delete patch.code; delete patch.id
  const client = await Client.findOneAndUpdate(
    { _id: req.params.id, agency: req.agencyId }, patch, { new: true, runValidators: true },
  )
  if (!client) throw ApiError.notFound('Client not found')
  // milestone: converting/closing a lead retires its chase tasks
  await onClient(req.agency, client)
  res.json(client)
})

/** DELETE /api/clients/:id */
export const remove = asyncHandler(async (req, res) => {
  const client = await Client.findOneAndDelete({ _id: req.params.id, agency: req.agencyId })
  if (!client) throw ApiError.notFound('Client not found')
  await onRecordDeleted(req.agencyId, 'client', client._id)
  res.json({ ok: true, id: req.params.id })
})

/** POST /api/clients/:id/docs */
export const addDoc = asyncHandler(async (req, res) => {
  const client = await Client.findOne({ _id: req.params.id, agency: req.agencyId })
  if (!client) throw ApiError.notFound('Client not found')
  const doc = { ...req.body }
  // safety net: push a raw data-URL document straight to Cloudinary
  if (doc.url) doc.url = await uploadIfDataUrl(doc.url, { folder: `agencies/${req.agencyId}/client-docs` })
  client.docs.unshift({ uploadedAt: new Date().toISOString().slice(0, 10), ...doc })
  await client.save()
  res.status(201).json(client)
})

/** DELETE /api/clients/:id/docs/:docId */
export const removeDoc = asyncHandler(async (req, res) => {
  const client = await Client.findOne({ _id: req.params.id, agency: req.agencyId })
  if (!client) throw ApiError.notFound('Client not found')
  client.docs.pull(req.params.docId)
  await client.save()
  res.json(client)
})
