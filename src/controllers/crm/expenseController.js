import { asyncHandler } from '../../utils/asyncHandler.js'
import { ApiError } from '../../utils/ApiError.js'
import { expenseCode } from '../../utils/codes.js'
import Expense from '../../models/Expense.js'

/** GET /api/expenses  (?q=&category=&from=&to=) */
export const list = asyncHandler(async (req, res) => {
  const q = { agency: req.agencyId }
  if (req.query.category) q.category = req.query.category
  if (req.query.from || req.query.to) {
    q.date = {}
    if (req.query.from) q.date.$gte = String(req.query.from)
    if (req.query.to) q.date.$lte = String(req.query.to)
  }
  if (req.query.q) {
    const rx = new RegExp(String(req.query.q).trim(), 'i')
    q.$or = [{ code: rx }, { supplier: rx }, { description: rx }, { packageCode: rx }, { reference: rx }]
  }
  const items = await Expense.find(q).sort('-date -createdAt')
  res.json({ items, total: items.length })
})

/** POST /api/expenses */
export const create = asyncHandler(async (req, res) => {
  const body = { ...req.body }
  if (body.packageId && !body.package) body.package = body.packageId
  if (body.bookingId && !body.booking) body.booking = body.bookingId
  delete body.packageId; delete body.bookingId; delete body.id; delete body.agency; delete body.code
  const code = await expenseCode(req.agencyId)
  const rec = await Expense.create({
    agency: req.agencyId, code,
    date: body.date || new Date().toISOString().slice(0, 10),
    ...body,
    amount: Number(body.amount) || 0,
    gstInput: Number(body.gstInput) || 0,
  })
  res.status(201).json(rec)
})

/** PATCH /api/expenses/:id */
export const update = asyncHandler(async (req, res) => {
  const patch = { ...req.body }
  delete patch.agency; delete patch.code; delete patch.id
  const rec = await Expense.findOneAndUpdate({ _id: req.params.id, agency: req.agencyId }, patch, { new: true })
  if (!rec) throw ApiError.notFound('Expense not found')
  res.json(rec)
})

/** DELETE /api/expenses/:id */
export const remove = asyncHandler(async (req, res) => {
  const rec = await Expense.findOneAndDelete({ _id: req.params.id, agency: req.agencyId })
  if (!rec) throw ApiError.notFound('Expense not found')
  res.json({ ok: true, id: req.params.id })
})
