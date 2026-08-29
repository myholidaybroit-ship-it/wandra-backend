import { asyncHandler } from '../../utils/asyncHandler.js'
import { ApiError } from '../../utils/ApiError.js'
import Plan from '../../models/Plan.js'
import Agency from '../../models/Agency.js'
import {
  defaultFeaturesForPlan, defaultLimitsForPlan, FEATURE_GROUPS, LIMIT_DEFS, ROLE_MODULES,
  isFeatureKey, isLimitKey, normalizeFeatureMap,
} from '../../config/features.js'
import { PLAN_CATALOG } from '../../config/planCatalog.js'

/** GET /api/admin/plans */
export const list = asyncHandler(async (req, res) => {
  const plans = await Plan.find().sort('price')
  res.json({ items: plans })
})

/** GET /api/admin/feature-catalog — the master feature groups + limit defs. */
export const catalog = asyncHandler(async (req, res) => {
  res.json({ groups: FEATURE_GROUPS, limits: LIMIT_DEFS, roleModules: ROLE_MODULES })
})

/** PATCH /api/admin/plans/:key  (managed monthly pricing + copy + feature/limit maps) */
export const update = asyncHandler(async (req, res) => {
  const plan = await Plan.findOne({ key: req.params.key })
  if (!plan) throw ApiError.notFound('Plan not found')
  const { name, price, seatPrice, tagline, plus, color, featured, limit, billingCycle, annualDiscountPercent } = req.body
  if (name != null) plan.name = name
  if (plan.key === 'Free') plan.price = 0
  else if (price != null) {
    const monthlyPrice = Number(price)
    if (!Number.isFinite(monthlyPrice) || monthlyPrice < 0) throw ApiError.badRequest('Monthly price must be a non-negative number')
    plan.price = monthlyPrice
  }
  if (seatPrice != null) {
    const monthlySeatPrice = Number(seatPrice)
    if (!Number.isFinite(monthlySeatPrice) || monthlySeatPrice < 0) throw ApiError.badRequest('Seat price must be a non-negative number')
    plan.seatPrice = monthlySeatPrice
  }
  if (billingCycle != null) plan.billingCycle = billingCycle === 'yearly' ? 'yearly' : 'monthly'
  if (annualDiscountPercent != null) {
    const d = Number(annualDiscountPercent)
    plan.annualDiscountPercent = Number.isFinite(d) ? Math.min(100, Math.max(0, d)) : 0
  }
  if (tagline != null) plan.tagline = tagline
  if (plus != null) plan.plus = plus
  if (color != null) plan.color = color
  if (featured != null) plan.featured = featured
  if (limit != null) {
    const value = Number(limit)
    if (!Number.isInteger(value) || value < -1) throw ApiError.badRequest('Plan card limit must be -1 or a non-negative integer')
    plan.limit = value
  }
  await plan.save()
  res.json(plan)
})

/** PATCH /api/admin/plans/:key/features  { key, value } | { patch } */
export const setFeatures = asyncHandler(async (req, res) => {
  const plan = await Plan.findOne({ key: req.params.key })
  if (!plan) throw ApiError.notFound('Plan not found')
  plan.features = { ...(plan.features || {}) }
  if (req.body.patch && typeof req.body.patch === 'object') {
    for (const [k, v] of Object.entries(req.body.patch)) {
      if (!isFeatureKey(k)) throw ApiError.badRequest(`Unknown feature key: ${k}`)
      plan.features[k] = !!v
    }
  } else if (req.body.key != null) {
    if (!isFeatureKey(req.body.key)) throw ApiError.badRequest(`Unknown feature key: ${req.body.key}`)
    plan.features[req.body.key] = !!req.body.value
  } else {
    throw ApiError.badRequest('Provide a feature key/value or patch object')
  }
  plan.markModified('features')
  await plan.save()
  res.json(plan)
})

/** PATCH /api/admin/plans/:key/limits  { key, value } */
export const setLimit = asyncHandler(async (req, res) => {
  const plan = await Plan.findOne({ key: req.params.key })
  if (!plan) throw ApiError.notFound('Plan not found')
  if (!isLimitKey(req.body.key)) throw ApiError.badRequest(`Unknown limit key: ${req.body.key}`)
  const value = Number(req.body.value)
  if (!Number.isInteger(value) || value < -1) throw ApiError.badRequest('Limit must be -1 or a non-negative integer')
  plan.limits = { ...(plan.limits || {}), [req.body.key]: value }
  plan.markModified('limits')
  await plan.save()
  res.json(plan)
})

/** POST /api/admin/plans/:key/reset — back to hard-coded catalog defaults. */
export const resetToCatalog = asyncHandler(async (req, res) => {
  const plan = await Plan.findOne({ key: req.params.key })
  if (!plan) throw ApiError.notFound('Plan not found')
  plan.features = defaultFeaturesForPlan(plan.key)
  plan.limits = defaultLimitsForPlan(plan.key)
  const catalog = PLAN_CATALOG.find((item) => item.key === plan.key)
  if (catalog) {
    plan.price = catalog.price
    plan.seatPrice = catalog.seatPrice || 0
    plan.billingCycle = catalog.billingCycle || 'monthly'
    plan.annualDiscountPercent = catalog.annualDiscountPercent || 0
    plan.tagline = catalog.tagline
  }
  plan.markModified('features'); plan.markModified('limits')
  await plan.save()
  res.json(plan)
})

/** POST /api/admin/plans/:key/apply — push plan maps onto every agency on it. */
export const applyToAgencies = asyncHandler(async (req, res) => {
  const plan = await Plan.findOne({ key: req.params.key })
  if (!plan) throw ApiError.notFound('Plan not found')
  const features = normalizeFeatureMap({ ...defaultFeaturesForPlan(plan.key), ...(plan.features || {}) })
  const limits = { ...defaultLimitsForPlan(plan.key), ...(plan.limits || {}) }
  const result = await Agency.updateMany({ plan: plan.key }, { $set: { features, limits } })
  res.json({ ok: true, count: result.modifiedCount })
})
