import { asyncHandler } from '../../utils/asyncHandler.js'
import Role from '../../models/Role.js'
import User from '../../models/User.js'
import { permMap } from '../../services/permissions.js'

/**
 * Roles are read-only inside the CRM. Agencies see what each role can access,
 * but creating roles / changing permissions is done by the Wandra team from
 * the admin panel (see controllers/admin/roleController.js) after the agency
 * sends a request through Help & Support.
 */

/**
 * GET /api/roles — each role with a RESOLVED `access` map alongside its raw
 * `perms`. The CRM matrix renders `access` directly, so what an agency sees is
 * literally what the API gatekeeper enforces — no second copy of the rule in
 * the frontend to drift out of sync.
 */
export const list = asyncHandler(async (req, res) => {
  const [roles, users] = await Promise.all([
    Role.find({ agency: req.agencyId }).sort('createdAt'),
    User.find({ agency: req.agencyId }).select('role'),
  ])
  const counts = users.reduce((m, u) => { m[u.role] = (m[u.role] || 0) + 1; return m }, {})
  const items = roles.map((r) => ({ ...r.toJSON(), access: permMap(r), members: counts[r.name] || 0 }))
  res.json({ items, total: items.length })
})
