import { asyncHandler } from '../../utils/asyncHandler.js'
import { ApiError } from '../../utils/ApiError.js'
import { adminInvoiceCode } from '../../utils/codes.js'
import { todayISO, addMonths, monthLabel, daysUntil } from '../../utils/date.js'
import Agency from '../../models/Agency.js'
import Transaction from '../../models/Transaction.js'
import { planFeatureMap, planLimitMap } from '../../services/plans.js'
import { newTrial } from '../../services/trial.js'
import Plan from '../../models/Plan.js'

async function proBillingMonths() {
  const plan = await Plan.findOne({ key: 'Pro' }).select('billingCycle')
  return (plan?.billingCycle || 'yearly') === 'yearly' ? 12 : 1
}

async function record(agency, data) {
  const code = await adminInvoiceCode()
  return Transaction.create({
    code,
    agency: agency._id,
    agencyName: agency.name,
    plan: 'Pro',
    status: 'paid',
    ...data,
  })
}

function paymentData(body = {}) {
  const originalPrice = Number(body.originalPrice)
  const discountPercent = Number(body.discountPercent || 0)
  if (!Number.isFinite(originalPrice) || originalPrice <= 0) throw ApiError.badRequest('Original price must be greater than zero')
  if (!Number.isFinite(discountPercent) || discountPercent < 0 || discountPercent > 100) throw ApiError.badRequest('Discount must be between 0 and 100')
  if (!String(body.method || '').trim()) throw ApiError.badRequest('Payment method is required')
  if (!String(body.reference || '').trim()) throw ApiError.badRequest('Payment reference is required')
  const discount = Math.round(originalPrice * discountPercent / 100)
  if (originalPrice - discount <= 0) throw ApiError.badRequest('Payment amount must be greater than zero')
  return {
    method: String(body.method).trim(), originalPrice, discountPercent, discount,
    amount: originalPrice - discount, reference: String(body.reference).trim(),
    proof: body.proof || '', proofKind: body.proofKind || '', proofName: body.proofName || '',
    note: String(body.note || '').trim(),
  }
}

/** POST /api/admin/agencies/:id/activate-pro  { method, originalPrice, discountPercent, discount, amount, proof, proofKind, reference, note } */
export const activatePro = asyncHandler(async (req, res) => {
  const agency = await Agency.findById(req.params.id)
  if (!agency) throw ApiError.notFound('Agency not found')
  if (agency.plan === 'Pro') throw ApiError.conflict('Agency is already on Pro')
  const payment = paymentData(req.body)
  const since = todayISO()
  const billingMonths = await proBillingMonths()
  const renewalOn = addMonths(since, billingMonths)
  agency.plan = 'Pro'
  agency.features = await planFeatureMap('Pro')
  agency.limits = await planLimitMap('Pro')
  agency.markModified('features'); agency.markModified('limits')
  agency.billing = { since, renewalOn }
  agency.renewal = { status: 'none' }
  agency.trial = null   // Pro has no trial
  await agency.save()
  const tx = await record(agency, { type: 'subscription', period: billingMonths === 12 ? `${since} – ${renewalOn}` : monthLabel(since), ...payment })
  res.status(201).json({ agency: agency.toJSON(), transaction: tx })
})

/** POST /api/admin/agencies/:id/downgrade */
export const downgradeToFree = asyncHandler(async (req, res) => {
  const agency = await Agency.findById(req.params.id)
  if (!agency) throw ApiError.notFound('Agency not found')
  agency.plan = 'Free'
  agency.features = await planFeatureMap('Free')
  agency.limits = await planLimitMap('Free')
  agency.markModified('features'); agency.markModified('limits')
  agency.billing = null
  agency.renewal = { status: 'none' }
  agency.trial = newTrial()   // back on Free → fresh trial window so they aren't instantly locked out
  await agency.save()
  res.json(agency)
})

/** POST /api/admin/agencies/:id/renewal/request */
export const requestRenewal = asyncHandler(async (req, res) => {
  const agency = await Agency.findById(req.params.id)
  if (!agency) throw ApiError.notFound('Agency not found')
  if (agency.plan !== 'Pro') throw ApiError.badRequest('Only Pro agencies can receive renewal requests')
  agency.renewal = { status: 'requested', requestedOn: todayISO() }
  await agency.save()
  res.json(agency)
})

/** POST /api/admin/agencies/:id/renewal/cancel */
export const cancelRenewal = asyncHandler(async (req, res) => {
  const agency = await Agency.findById(req.params.id)
  if (!agency) throw ApiError.notFound('Agency not found')
  if (agency.plan !== 'Pro') throw ApiError.badRequest('Only Pro agencies have renewals')
  agency.renewal = { status: 'none' }
  await agency.save()
  res.json(agency)
})

/** POST /api/admin/agencies/:id/renewal/respond  { answer: 'accepted'|'declined' } */
export const respondRenewal = asyncHandler(async (req, res) => {
  const { answer } = req.body
  if (!['accepted', 'declined'].includes(answer)) throw ApiError.badRequest('Invalid answer')
  const agency = await Agency.findById(req.params.id)
  if (!agency) throw ApiError.notFound('Agency not found')
  if (agency.plan !== 'Pro') throw ApiError.badRequest('Only Pro agencies have renewals')
  agency.renewal = { ...agency.renewal?.toObject?.(), status: answer, respondedOn: todayISO() }
  await agency.save()
  res.json(agency)
})

/** POST /api/admin/agencies/:id/renewal/record  { ...payment } — extends cycle + invoice. */
export const recordRenewal = asyncHandler(async (req, res) => {
  const agency = await Agency.findById(req.params.id)
  if (!agency) throw ApiError.notFound('Agency not found')
  if (agency.plan !== 'Pro') throw ApiError.badRequest('Only Pro agencies can be renewed')
  const payment = paymentData(req.body)
  const from = agency.billing?.renewalOn && daysUntil(agency.billing.renewalOn) > 0
    ? agency.billing.renewalOn : todayISO()
  const billingMonths = await proBillingMonths()
  const renewalOn = addMonths(from, billingMonths)
  agency.billing = { since: agency.billing?.since || todayISO(), renewalOn }
  agency.renewal = { status: 'none' }
  await agency.save()
  const tx = await record(agency, { type: 'renewal', period: billingMonths === 12 ? `${from} – ${renewalOn}` : monthLabel(renewalOn), ...payment })
  res.status(201).json({ agency: agency.toJSON(), transaction: tx })
})
