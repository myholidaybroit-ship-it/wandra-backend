import { asyncHandler } from '../../utils/asyncHandler.js'
import { ApiError } from '../../utils/ApiError.js'
import { signToken } from '../../utils/jwt.js'
import { trialState } from '../../services/trial.js'
import User from '../../models/User.js'
import Agency from '../../models/Agency.js'
import Role from '../../models/Role.js'
import { permMap, loadRole } from '../../services/permissions.js'

export const TRIAL_ENDED_MSG = 'Your free trial has ended. Please upgrade to the Pro plan or contact Wandra to extend your trial.'

const sessionCookieOptions = {
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: 'lax',
  path: '/api',
}

/** Shape the /me payload the CRM store bootstraps from. */
async function sessionPayload(user, agency) {
  const role = await loadRole(agency._id, user.role)
  // the resolved allow/deny map for every ROLE_MODULES key — the CRM gates its
  // nav and routes off exactly this, so the UI can't offer what the API refuses
  const perms = permMap(role)
  return {
    user: user.toJSON(),
    agency: agency.toJSON(),
    role: role ? role.toJSON() : null,
    perms,
    isAdmin: !!role?.system,
    canSeePricing: perms.viewPricing,
  }
}

/** POST /api/auth/login  { email, password } */
export const login = asyncHandler(async (req, res) => {
  const { email, password } = req.body
  if (!email || !password) throw ApiError.badRequest('Email and password are required')
  const user = await User.findOne({ email: String(email).trim().toLowerCase() }).select('+passwordHash +sessionVersion')
  if (!user) throw ApiError.unauthorized('Invalid credentials')

  const agency = await Agency.findById(user.agency)
  if (!agency) throw ApiError.unauthorized('Agency not found')
  if (agency.status === 'suspended') throw ApiError.forbidden('Your agency account is suspended. Contact Wandra support.')
  if (trialState(agency).expired) throw ApiError.forbidden(TRIAL_ENDED_MSG)
  if (user.status !== 'Active') throw ApiError.forbidden('Your account is inactive.')
  if (!(await user.checkPassword(password))) throw ApiError.unauthorized('Invalid credentials')

  const token = signToken({ realm: 'agency', sub: user.id, agency: agency.id, role: user.role, ver: user.sessionVersion || 0 })
  res.cookie('token', token, { ...sessionCookieOptions, maxAge: 7 * 24 * 60 * 60 * 1000 })
  res.json({ token, ...(await sessionPayload(user, agency)) })
})

/** POST /api/auth/logout */
export const logout = asyncHandler(async (req, res) => {
  res.clearCookie('token', sessionCookieOptions)
  res.json({ ok: true })
})

/** GET /api/auth/me */
export const me = asyncHandler(async (req, res) => {
  res.json(await sessionPayload(req.user, req.agency))
})

/** POST /api/auth/password  { current, next } */
export const changePassword = asyncHandler(async (req, res) => {
  const { current, next } = req.body
  if (!next || String(next).length < 8) throw ApiError.badRequest('New password must be at least 8 characters')
  const user = await User.findById(req.user.id).select('+passwordHash +sessionVersion')
  if (!(await user.checkPassword(current || ''))) throw ApiError.badRequest('Current password is incorrect')
  await user.setPassword(next)
  user.sessionVersion = (user.sessionVersion || 0) + 1
  await user.save()
  res.json({ ok: true })
})
