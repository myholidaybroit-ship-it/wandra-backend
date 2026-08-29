/**
 * Role permissions — the single source of truth for "is this user allowed to
 * touch this module?", shared by the route gatekeeper and the session payload.
 *
 * The rule itself lives in config/features.js (`rolePermOn`) so the backend,
 * the CRM matrix and the admin editor can never drift apart. This module only
 * adapts a Mongoose Role doc (whose `perms` is a Map) into the plain shape it
 * expects, and caches the lookup per request.
 */
import Role from '../models/Role.js'
import { rolePermOn, ROLE_MODULES } from '../config/features.js'

/** Mongoose Role doc → { system, perms: {…} }. Accepts plain objects too. */
export function plainRole(role) {
  if (!role) return null
  const perms = role.perms instanceof Map
    ? Object.fromEntries(role.perms)
    : (role.perms && typeof role.perms.toObject === 'function' ? role.perms.toObject() : (role.perms || {}))
  return { system: !!role.system, name: role.name, perms }
}

/** Is `moduleKey` allowed for this role? A MISSING role fails closed — a user
 *  whose role string matches no Role document must not inherit the module
 *  defaults (that quietly handed `viewPricing` to misconfigured accounts). */
export function hasPerm(role, moduleKey) {
  const r = plainRole(role)
  if (!r) return false
  return rolePermOn(r, moduleKey)
}

/** The full allowed/denied map for a role — sent to the CRM so the UI matches the API. */
export function permMap(role) {
  const r = plainRole(role)
  return Object.fromEntries(ROLE_MODULES.map((m) => [m.key, r ? rolePermOn(r, m.key) : false]))
}

/** Load a tenant role by name — case-insensitive, so a user stored with
 *  role "operations" still resolves the "Operations" role document. */
const escRx = (v) => String(v || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
export function loadRole(agencyId, name) {
  return Role.findOne({ agency: agencyId, name: new RegExp(`^${escRx(name)}$`, 'i') })
}

export default { plainRole, hasPerm, permMap, loadRole }
