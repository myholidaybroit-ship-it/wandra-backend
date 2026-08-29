import { asyncHandler } from '../utils/asyncHandler.js'
import { ApiError } from '../utils/ApiError.js'
import { extractToken, verifyToken } from '../utils/jwt.js'
import { trialState } from '../services/trial.js'
import AdminUser from '../models/AdminUser.js'
import User from '../models/User.js'
import Agency from '../models/Agency.js'
import Role from '../models/Role.js'
import { hasPerm, loadRole } from '../services/permissions.js'

/** Super-admin realm — protects /api/admin/* (except auth). */
export const adminAuth = asyncHandler(async (req, res, next) => {
  const token = extractToken(req)
  if (!token) throw ApiError.unauthorized('Missing token')
  const payload = verifyToken(token)
  if (payload.realm !== 'admin') throw ApiError.forbidden('Admin access required')
  const admin = await AdminUser.findById(payload.sub)
  if (!admin) throw ApiError.unauthorized('Admin account not found')
  req.admin = admin
  next()
})

/** Agency realm — protects /api/* CRM routes. Attaches user + agency + tenant id. */
export const agencyAuth = asyncHandler(async (req, res, next) => {
  const token = extractToken(req)
  if (!token) throw ApiError.unauthorized('Missing token')
  const payload = verifyToken(token)
  if (payload.realm !== 'agency') throw ApiError.forbidden('Agency access required')

  const [user, agency] = await Promise.all([
    User.findById(payload.sub).select('+sessionVersion'),
    Agency.findById(payload.agency),
  ])
  if (!user || !agency) throw ApiError.unauthorized('Account not found')
  if (Number(payload.ver || 0) !== Number(user.sessionVersion || 0)) throw ApiError.unauthorized('Session has been revoked')
  if (String(user.agency) !== String(agency._id)) throw ApiError.unauthorized('Session tenant mismatch')
  if (agency.status === 'suspended') throw ApiError.forbidden('Agency account suspended')
  if (trialState(agency).expired) throw ApiError.forbidden('Your free trial has ended. Please upgrade to the Pro plan or contact Wandra to extend it.')
  if (user.status !== 'Active') throw ApiError.forbidden('Your account is inactive.')

  req.user = user
  req.agency = agency
  req.agencyId = agency._id
  // the caller's role travels with the request — every downstream permission
  // check reads this one document instead of re-querying per route.
  req.role = await loadRole(agency._id, user.role)
  next()
})

/**
 * Route gatekeeper — require a role permission (a `ROLE_MODULES` key such as
 * 'invoices' or 'tasks'). Admin/system roles always pass; everything else
 * follows `rolePermOn`, the same rule the CRM matrix and the admin editor draw.
 *
 * Pair it with `requireFeature` on the same route: the feature check answers
 * "is the agency's PLAN entitled to this?" and this one answers "is this
 * TEAMMATE allowed to?". Both have to say yes.
 */
export function requirePerm(permKey) {
  return asyncHandler(async (req, res, next) => {
    if (hasPerm(req.role, permKey)) return next()
    throw ApiError.forbidden(
      `Your role (${req.user?.role || 'unknown'}) doesn't have access to this. Ask an agency admin to request the change.`,
    )
  })
}
