import { asyncHandler } from '../../utils/asyncHandler.js'
import { ApiError } from '../../utils/ApiError.js'
import { bookingCode } from '../../utils/codes.js'
import Booking from '../../models/Booking.js'
import Package from '../../models/Package.js'
import Quotation from '../../models/Quotation.js'
import Client from '../../models/Client.js'
import Invoice from '../../models/Invoice.js'
import { createInvoiceDoc, invoiceTotal } from './invoiceController.js'
import { computePricing } from '../../services/pricing.js'
import { onBooking, onQuoteClosed, onRecordDeleted, onInvoice } from '../../services/followups.js'
import { buildSchedule, allocate } from '../../services/paymentSchedule.js'

const today = () => new Date().toISOString().slice(0, 10)

/**
 * Government-format tax fields for a package's auto-invoice: the quote's GST and
 * TCS ride onto the invoice as their own labelled lines (exact amounts, so the
 * invoice total always equals the booked value), and the item rate is the
 * pre-tax base.
 */
function taxFieldsFor(pkg, grandTotal) {
  const p = pkg?.pricing || {}
  const gstOn = p.taxEnabled === true && Number(p.taxPercent) > 0
  const tcsOn = p.tcsEnabled === true && Number(p.tcsPercent) > 0
  const gstAmount = gstOn ? Number(p.tax ?? p.gstAmount) || 0 : 0
  const tcsAmount = tcsOn ? Number(p.tcsAmount) || 0 : 0
  return {
    rate: Math.max(0, (Number(grandTotal) || 0) - gstAmount - tcsAmount),
    gst: gstOn, gstPercent: gstOn ? Number(p.taxPercent) || 0 : 0, gstAmount: gstOn ? gstAmount : null,
    tcs: tcsOn, tcsPercent: tcsOn ? Number(p.tcsPercent) || 0 : 2, tcsAmount: tcsOn ? tcsAmount : null,
  }
}

/** GET /api/bookings */
export const list = asyncHandler(async (req, res) => {
  const q = { agency: req.agencyId }
  if (req.query.status) q.status = req.query.status
  const items = await Booking.find(q).sort('-createdAt')
  res.json({ items, total: items.length })
})

/** GET /api/bookings/:id */
export const getOne = asyncHandler(async (req, res) => {
  const booking = await Booking.findOne({ _id: req.params.id, agency: req.agencyId })
  if (!booking) throw ApiError.notFound('Booking not found')
  res.json(booking)
})

/**
 * POST /api/bookings/from-package  { packageId }
 * Converts a package into a booking, auto-generates its invoice, moves the
 * package → Booked, confirms the quotation, and converts the client.
 */
export const fromPackage = asyncHandler(async (req, res) => {
  const pkg = await Package.findOne({ _id: req.body.packageId, agency: req.agencyId })
  if (!pkg) throw ApiError.notFound('Package not found')

  const existing = await Booking.findOne({ agency: req.agencyId, package: pkg._id, status: { $ne: 'Cancelled' } })
  if (existing) return res.json(existing)

  const pr = computePricing(pkg.toObject())
  const destShort = (pkg.destination || '').split(' - ')[0]
  const tf = taxFieldsFor(pkg, pr.grandTotal)
  const inv = await createInvoiceDoc(req.agencyId, {
    client: pkg.client, clientName: pkg.clientName, type: 'Booking', package: pkg._id,
    issueDate: today(), dueDate: pkg.startDate || '', status: 'Unpaid',
    gst: tf.gst, gstPercent: tf.gstPercent, gstAmount: tf.gstAmount,
    tcs: tf.tcs, tcsPercent: tf.tcsPercent, tcsAmount: tf.tcsAmount,
    items: [{ description: `Travel Package ${pkg.code} — ${destShort} (${pkg.nights}N/${pkg.days}D)`, qty: 1, rate: tf.rate, tax: 0 }],
  })

  const code = await bookingCode(req.agencyId)
  // a confirmed trip always starts with a payment plan — advance now, balance
  // before departure — which the agent can re-shape from the booking page
  const schedule = req.agency.features?.['bookings.payment_schedule'] === true
    ? allocate(buildSchedule(pr.grandTotal, { travelDate: pkg.startDate, bookingDate: today() }), pkg.paid || 0)
    : []
  const booking = await Booking.create({
    agency: req.agencyId, code, package: pkg._id, invoice: inv._id,
    clientName: pkg.clientName, travelDate: pkg.startDate, status: 'Active',
    value: pr.grandTotal, paid: pkg.paid || 0, payments: [], schedule,
  })
  inv.booking = booking._id
  await inv.save()

  pkg.status = 'Booked'
  pkg.logs.unshift({ text: `Booking ${booking.code} created · Invoice ${inv.code} generated`, at: today() })
  await pkg.save()

  await Quotation.updateOne({ agency: req.agencyId, package: pkg._id }, { $set: { status: 'Confirmed' } })
  await Client.updateMany(
    { agency: req.agencyId, $or: [{ _id: pkg.client }, { name: pkg.clientName }] },
    { $set: { tripStatus: 'Converted' } },
  )
  // milestone: booking confirmed — stop chasing the quote, start the trip runway
  // (documents → balance → pre-departure → testimonial)
  await onQuoteClosed(req.agency, pkg)
  await onBooking(req.agency, booking, pkg)
  res.status(201).json(booking)
})

/** POST /api/bookings/:id/cancel — rolls the package + invoice back. */
export const cancel = asyncHandler(async (req, res) => {
  const booking = await Booking.findOne({ _id: req.params.id, agency: req.agencyId })
  if (!booking) throw ApiError.notFound('Booking not found')
  booking.status = 'Cancelled'
  await booking.save()
  await onBooking(req.agency, booking, null)
  if (booking.invoice) await Invoice.updateOne({ _id: booking.invoice, agency: req.agencyId }, { $set: { status: 'Cancelled' } })
  if (booking.package) {
    const pkg = await Package.findOne({ _id: booking.package, agency: req.agencyId })
    if (pkg) {
      pkg.status = 'Quoted'
      pkg.logs.unshift({ text: `Booking ${booking.code} cancelled`, at: today() })
      await pkg.save()
      await Quotation.updateOne({ agency: req.agencyId, package: pkg._id }, { $set: { status: 'Sent' } })
    }
  }
  res.json(booking)
})

/** DELETE /api/bookings/:id — remove a booking and its auto-generated invoice,
 *  and roll the package/quotation back to a quoted state (mirrors cancel). */
export const remove = asyncHandler(async (req, res) => {
  const booking = await Booking.findOne({ _id: req.params.id, agency: req.agencyId })
  if (!booking) throw ApiError.notFound('Booking not found')
  if (booking.invoice) await Invoice.deleteOne({ _id: booking.invoice, agency: req.agencyId })
  if (booking.package) {
    const pkg = await Package.findOne({ _id: booking.package, agency: req.agencyId })
    if (pkg) {
      pkg.status = 'Quoted'
      pkg.logs.unshift({ text: `Booking ${booking.code} deleted`, at: today() })
      await pkg.save()
      await Quotation.updateOne({ agency: req.agencyId, package: pkg._id }, { $set: { status: 'Sent' } })
    }
  }
  await Booking.deleteOne({ _id: booking._id, agency: req.agencyId })
  await onRecordDeleted(req.agencyId, 'booking', booking._id)
  res.json({ ok: true, id: req.params.id })
})

/** One consolidated invoice for a booking that doesn't have one yet —
 *  older bookings join the same pipeline the moment money moves on them. */
async function ensureBookingInvoice(req, booking, pkg) {
  if (booking.invoice) {
    const existing = await Invoice.findOne({ _id: booking.invoice, agency: req.agencyId })
    if (existing) return existing
  }
  const destShort = (pkg?.destination || '').split(' - ')[0]
  const tf = taxFieldsFor(pkg, Number(booking.value) || 0)
  const inv = await createInvoiceDoc(req.agencyId, {
    client: pkg?.client, clientName: booking.clientName, type: 'Booking',
    package: booking.package, booking: booking._id,
    issueDate: today(), dueDate: booking.travelDate || '', status: 'Unpaid',
    gst: tf.gst, gstPercent: tf.gstPercent, gstAmount: tf.gstAmount,
    tcs: tf.tcs, tcsPercent: tf.tcsPercent, tcsAmount: tf.tcsAmount,
    items: [{
      description: pkg
        ? `Travel Package ${pkg.code} — ${destShort} (${pkg.nights}N/${pkg.days}D)`
        : `Travel booking ${booking.code}`,
      qty: 1, rate: tf.rate, tax: 0,
    }],
  })
  booking.invoice = inv._id
  await booking.save()
  return inv
}

/** POST /api/bookings/:id/payments  { date, method, reference, amount }
 *  One pipeline: the payment lands on the booking AND its invoice — the
 *  invoice's paid/balance always mirrors the collection, and it flips to
 *  Paid on its own the moment the balance clears. */
export const addPayment = asyncHandler(async (req, res) => {
  const booking = await Booking.findOne({ _id: req.params.id, agency: req.agencyId })
  if (!booking) throw ApiError.notFound('Booking not found')
  booking.payments.push(req.body)
  booking.paid = (booking.paid || 0) + Number(req.body.amount || 0)
  // instalments settle in order against the money actually collected
  booking.schedule = allocate(booking.schedule, booking.paid)
  await booking.save()
  const pkg = booking.package ? await Package.findOne({ _id: booking.package, agency: req.agencyId }) : null
  const inv = await ensureBookingInvoice(req, booking, pkg)
  if (inv && inv.status !== 'Cancelled') {
    inv.payments.push({
      date: req.body.date || today(), method: req.body.method || '',
      reference: req.body.reference || '', amount: Number(req.body.amount || 0),
    })
    const total = invoiceTotal(inv)
    const paid = inv.payments.reduce((s, p) => s + Number(p.amount || 0), 0)
    inv.status = paid >= total && total > 0 ? 'Paid' : paid > 0 ? 'Partial' : inv.status
    await inv.save()
    await onInvoice(req.agency, inv)
  }
  // milestone: a payment may have cleared the balance — retire the chase
  await onBooking(req.agency, booking, pkg)
  res.json(booking)
})

/** PATCH /api/bookings/:id/status  { status } */
export const setStatus = asyncHandler(async (req, res) => {
  const booking = await Booking.findOneAndUpdate(
    { _id: req.params.id, agency: req.agencyId }, { status: req.body.status }, { new: true },
  )
  if (!booking) throw ApiError.notFound('Booking not found')
  await onBooking(req.agency, booking, null)
  res.json(booking)
})

/**
 * PATCH /api/bookings/:id/schedule  { schedule: [{ label, percent, amount, dueDate, note }] }
 * Replace the payment plan. Amounts are re-settled against what's collected,
 * so the plan can never claim more paid than the ledger shows.
 */
export const setSchedule = asyncHandler(async (req, res) => {
  const booking = await Booking.findOne({ _id: req.params.id, agency: req.agencyId })
  if (!booking) throw ApiError.notFound('Booking not found')
  const rows = (req.body.schedule || []).map((r) => ({
    label: String(r.label || 'Instalment'),
    percent: Number(r.percent) || 0,
    amount: Math.round(Number(r.amount) || 0),
    dueDate: String(r.dueDate || '').slice(0, 10),
    note: r.note || '',
  }))
  booking.schedule = allocate(rows, booking.paid || 0)
  await booking.save()
  const pkg = booking.package ? await Package.findOne({ _id: booking.package, agency: req.agencyId }) : null
  await onBooking(req.agency, booking, pkg)
  res.json(booking)
})

/**
 * POST /api/bookings/:id/schedule/generate  { template? }
 * Rebuild the default plan (advance + balance) from the booking's own value.
 */
export const generateSchedule = asyncHandler(async (req, res) => {
  const booking = await Booking.findOne({ _id: req.params.id, agency: req.agencyId })
  if (!booking) throw ApiError.notFound('Booking not found')
  const rows = buildSchedule(booking.value, {
    travelDate: booking.travelDate,
    bookingDate: today(),
    ...(req.body.template ? { template: req.body.template } : {}),
  })
  booking.schedule = allocate(rows, booking.paid || 0)
  await booking.save()
  const pkg = booking.package ? await Package.findOne({ _id: booking.package, agency: req.agencyId }) : null
  await onBooking(req.agency, booking, pkg)
  res.json(booking)
})
