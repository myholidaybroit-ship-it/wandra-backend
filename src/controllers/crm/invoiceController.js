import { asyncHandler } from '../../utils/asyncHandler.js'
import { ApiError } from '../../utils/ApiError.js'
import { invoiceCode } from '../../utils/codes.js'
import Invoice from '../../models/Invoice.js'
import Booking from '../../models/Booking.js'
import { onInvoice, onBooking, onRecordDeleted } from '../../services/followups.js'
import { allocate } from '../../services/paymentSchedule.js'
import { invoiceTotal } from '../../services/invoiceMath.js'

export const itemsTotal = (items = []) => items.reduce((s, it) => s + (it.qty || 0) * (it.rate || 0) * (1 + (it.tax || 0) / 100), 0)
export { invoiceTotal }
const validateInvoiceFeatures = (agency, body = {}, { creating = false } = {}) => {
  if (!creating && body.gst === undefined && body.type === undefined && body.items === undefined) return
  const gst = body.gst === true || body.type === 'GST' || (body.items || []).some((item) => Number(item.tax || 0) > 0)
  const feature = gst ? 'invoices.gst' : 'invoices.non_gst'
  if (agency.features?.[feature] !== true) throw ApiError.paymentRequired(`This feature (${feature}) is not enabled on your plan.`)
}

/** Create an invoice (used by the route and internally by bookings). */
export async function createInvoiceDoc(agencyId, data) {
  const code = await invoiceCode(agencyId)
  return Invoice.create({
    agency: agencyId, code, status: data.status || 'Draft', payments: [], items: [], ...data,
  })
}

/** GET /api/invoices */
export const list = asyncHandler(async (req, res) => {
  const q = { agency: req.agencyId }
  if (req.query.status) q.status = req.query.status
  if (req.query.q) {
    const rx = new RegExp(String(req.query.q).trim(), 'i')
    q.$or = [{ code: rx }, { clientName: rx }]
  }
  const items = await Invoice.find(q).sort('-createdAt')
  res.json({ items, total: items.length })
})

/** GET /api/invoices/:id */
export const getOne = asyncHandler(async (req, res) => {
  const inv = await Invoice.findOne({ _id: req.params.id, agency: req.agencyId })
  if (!inv) throw ApiError.notFound('Invoice not found')
  res.json(inv)
})

/** POST /api/invoices */
export const create = asyncHandler(async (req, res) => {
  validateInvoiceFeatures(req.agency, req.body, { creating: true })
  // the form sends *Id aliases — map them onto the real refs before saving
  const body = { ...req.body }
  if (body.bookingId && !body.booking) body.booking = body.bookingId
  if (body.packageId && !body.package) body.package = body.packageId
  if (body.clientId && !body.client) body.client = body.clientId
  delete body.bookingId; delete body.packageId; delete body.clientId
  const inv = await createInvoiceDoc(req.agencyId, body)
  // an invoice created for a booking BECOMES that booking's invoice — payments
  // recorded on the booking land here instead of spawning a second one
  if (inv.booking) {
    await Booking.updateOne({ _id: inv.booking, agency: req.agencyId, invoice: null }, { $set: { invoice: inv._id } })
  }
  // milestone: an unpaid invoice with a due date schedules its own chase
  await onInvoice(req.agency, inv)
  res.status(201).json(inv)
})

/** PATCH /api/invoices/:id */
export const update = asyncHandler(async (req, res) => {
  const patch = { ...req.body }
  validateInvoiceFeatures(req.agency, patch)
  delete patch.agency; delete patch.code; delete patch.id
  const inv = await Invoice.findOneAndUpdate({ _id: req.params.id, agency: req.agencyId }, patch, { new: true })
  if (!inv) throw ApiError.notFound('Invoice not found')
  await onInvoice(req.agency, inv)
  res.json(inv)
})

/** DELETE /api/invoices/:id */
export const remove = asyncHandler(async (req, res) => {
  const inv = await Invoice.findOneAndDelete({ _id: req.params.id, agency: req.agencyId })
  if (!inv) throw ApiError.notFound('Invoice not found')
  await onRecordDeleted(req.agencyId, 'invoice', inv._id)
  res.json({ ok: true, id: req.params.id })
})

/** POST /api/invoices/:id/payments  { date, method, reference, amount } — recomputes status. */
export const addPayment = asyncHandler(async (req, res) => {
  const inv = await Invoice.findOne({ _id: req.params.id, agency: req.agencyId })
  if (!inv) throw ApiError.notFound('Invoice not found')
  inv.payments.push(req.body)
  const total = invoiceTotal(inv)
  const paid = inv.payments.reduce((s, p) => s + Number(p.amount || 0), 0)
  inv.status = paid >= total && total > 0 ? 'Paid' : paid > 0 ? 'Partial' : inv.status
  await inv.save()
  // one pipeline: money recorded on the invoice is money collected on the
  // booking too — its ledger, schedule and follow-ups move together
  if (inv.booking) {
    const bk = await Booking.findOne({ _id: inv.booking, agency: req.agencyId })
    if (bk) {
      bk.payments.push({
        date: req.body.date || new Date().toISOString().slice(0, 10),
        method: req.body.method || '', reference: req.body.reference || '',
        amount: Number(req.body.amount || 0),
      })
      bk.paid = (bk.paid || 0) + Number(req.body.amount || 0)
      bk.schedule = allocate(bk.schedule, bk.paid)
      await bk.save()
      await onBooking(req.agency, bk, null)
    }
  }
  // milestone: paid in full ⇒ the due/overdue chases retire themselves
  await onInvoice(req.agency, inv)
  res.json(inv)
})
