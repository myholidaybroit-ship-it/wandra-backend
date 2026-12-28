import { Router } from 'express'
import { agencyAuth, requirePerm } from '../middleware/auth.js'
import { requireFeature, enforceLimit } from '../middleware/planGate.js'
import Client from '../models/Client.js'
import Package from '../models/Package.js'

import * as auth from '../controllers/crm/authController.js'
import * as agency from '../controllers/crm/agencyController.js'
import * as master from '../controllers/crm/masterController.js'
import * as users from '../controllers/crm/userController.js'
import * as roles from '../controllers/crm/roleController.js'
import * as assignment from '../controllers/crm/assignmentController.js'
import * as inclusions from '../controllers/crm/inclusionController.js'
import * as clients from '../controllers/crm/clientController.js'
import * as packages from '../controllers/crm/packageController.js'
import { templates } from '../controllers/crm/templateController.js'
import * as bookings from '../controllers/crm/bookingController.js'
import * as invoices from '../controllers/crm/invoiceController.js'
import * as quotations from '../controllers/crm/quotationController.js'
import * as expenses from '../controllers/crm/expenseController.js'
import * as vouchers from '../controllers/crm/voucherController.js'
import * as stories from '../controllers/crm/storyController.js'
import * as landing from '../controllers/crm/landingController.js'
import * as dashboard from '../controllers/crm/dashboardController.js'
import * as config from '../controllers/crm/configController.js'
import * as support from '../controllers/crm/supportController.js'
import * as tasks from '../controllers/crm/taskController.js'
import { uploadAgency } from '../controllers/uploadController.js'

const router = Router()

// ── auth (public) ──
router.post('/auth/login', auth.login)
router.post('/auth/logout', auth.logout)

// everything below requires an agency token
router.use(agencyAuth)
router.get('/auth/me', auth.me)
router.post('/auth/password', auth.changePassword)

// vendor-owned support contact and tenant-safe inquiry submission
router.get('/support', support.getSettings)
router.post('/support/inquiries', support.createInquiry)

// agency profile + entitlements
router.get('/agency', agency.getProfile)
router.patch('/agency', requireFeature('branding.agency_profile'), requirePerm('settings'), agency.updateProfile)
router.get('/agency/features', agency.features)
router.post('/agency/renewal/respond', agency.respondRenewal)

// dashboard + platform config
router.get('/dashboard', requireFeature('dashboard.view'), requirePerm('dashboard'), dashboard.stats)
router.get('/config', config.config)

// file uploads → Cloudinary (returns a public URL)
router.post('/upload', uploadAgency)

// ── the gatekeeper: two independent gates on every module ──
//  1. requireFeature  → is the AGENCY's plan entitled to this? (admin-controlled,
//     per-agency/per-plan feature map)  → 402 Payment Required
//  2. requirePerm     → is this TEAMMATE's role allowed to?    → 403 Forbidden
// Both must pass. The CRM mirrors the same two checks on nav + routes, so the
// UI never offers something the API would refuse.
const gate = (base, feature, perm) => {
  if (feature) router.use(base, requireFeature(feature))
  if (perm) router.use(base, requirePerm(perm))
}

gate('/clients', 'crm.view', 'clients')
gate('/packages', 'builder.access', 'builder')
gate('/templates', 'builder.templates', 'builder')
gate('/itinerary-templates', 'builder.templates', 'builder')
gate('/bookings', 'bookings.view', 'bookings')
gate('/invoices', 'invoices.view', 'invoices')
gate('/quotations', 'quotations.view', 'builder')
gate('/vouchers', 'vouchers.view', 'vouchers')
gate('/destinations', 'master.destinations', 'master')
gate('/hotels', 'master.hotels', 'master')
gate('/cabs', 'master.cabs', 'master')
gate('/services', 'master.service_locations', 'master')
gate('/activities', 'master.activities', 'master')
gate('/cities', 'master.cities', 'master')
gate('/inclusions', 'master.inclusions', 'master')
gate('/landing', 'landing.builder', 'landing')
gate('/stories', 'reviews.view', null)   // reviews aren't a role module — plan gate only
gate('/assignment', 'team.lead_assignment', 'settings')
gate('/tasks', 'tasks.view', 'tasks')

// team & roles — both are read-only here: every user is a paid seat (₹999/user/month),
// so the Wandra team adds/edits/removes users and roles from the admin panel on request
router.get('/users', requireFeature('team.users'), requirePerm('settings'), users.list)
router.get('/roles', requireFeature('team.roles'), requirePerm('settings'), roles.list)

// lead assignment
router.get('/assignment', assignment.get)
router.patch('/assignment', requireFeature('team.round_robin'), assignment.update)
router.post('/assignment/rules', requireFeature('team.round_robin'), assignment.addRule)
router.patch('/assignment/rules/:ruleId', requireFeature('team.round_robin'), assignment.updateRule)
router.delete('/assignment/rules/:ruleId', requireFeature('team.round_robin'), assignment.removeRule)

// ── usage-limit gates (admin-controlled numeric caps per agency) ──
// A create past the cap returns 402. -1 / unset = unlimited. Only clients &
// packages are capped; destinations/hotels/cab types are unlimited on every plan,
// and team seats are provisioned by the Wandra team (never blocked here).
const startOfMonth = () => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), 1) }
const countBy = (Model, extra = () => ({})) => (req) => Model.countDocuments({ agency: req.agencyId, ...extra(req) })
const limitClients = enforceLimit('clients', countBy(Client))
const limitPackages = enforceLimit('packages', countBy(Package, () => ({ createdAt: { $gte: startOfMonth() } })))

// master data — a helper to mount standard CRUD (destinations/hotels/cabs are uncapped)
const mountCrud = (base, c, { del = true } = {}) => {
  router.get(base, c.list)
  router.post(base, c.create)
  router.get(`${base}/:id`, c.getOne)
  router.patch(`${base}/:id`, c.update)
  if (del) router.delete(`${base}/:id`, c.remove)
}
mountCrud('/destinations', master.destinations)
mountCrud('/hotels', master.hotels)
mountCrud('/cabs', master.cabs)
mountCrud('/services', master.services)
mountCrud('/activities', master.activities)
mountCrud('/cities', master.cities)
mountCrud('/templates', templates)
mountCrud('/itinerary-templates', config.itineraryTemplates)

// inclusion / exclusion presets
router.get('/inclusions', inclusions.get)
router.post('/inclusions', inclusions.add)
router.patch('/inclusions', inclusions.rename)
router.delete('/inclusions', inclusions.remove)

// clients / leads
router.get('/clients', clients.list)
router.post('/clients', requireFeature('crm.create'), limitClients, clients.create)
router.get('/clients/:id', clients.getOne)
router.patch('/clients/:id', requireFeature('crm.edit'), clients.update)
router.delete('/clients/:id', requireFeature('crm.delete'), clients.remove)
router.post('/clients/:id/docs', requireFeature('crm.documents'), clients.addDoc)
router.delete('/clients/:id/docs/:docId', requireFeature('crm.documents'), clients.removeDoc)

// packages / quotes
router.get('/packages', packages.list)
router.post('/packages', limitPackages, packages.create)
router.post('/packages/price', packages.price)
router.post('/packages/from-template', limitPackages, packages.fromTemplate)
router.get('/packages/:id', packages.getOne)
router.patch('/packages/:id', packages.update)
router.delete('/packages/:id', packages.remove)
router.patch('/packages/:id/status', packages.setStatus)
router.post('/packages/:id/logs', packages.addLog)

// bookings
router.get('/bookings', bookings.list)
router.post('/bookings/from-package', requireFeature('bookings.create'), requireFeature('invoices.create'), bookings.fromPackage)
router.get('/bookings/:id', bookings.getOne)
router.post('/bookings/:id/cancel', requireFeature('bookings.cancel'), bookings.cancel)
router.delete('/bookings/:id', requireFeature('bookings.cancel'), bookings.remove)
router.post('/bookings/:id/payments', requireFeature('bookings.payments'), bookings.addPayment)
router.patch('/bookings/:id/schedule', requireFeature('bookings.payment_schedule'), bookings.setSchedule)
router.post('/bookings/:id/schedule/generate', requireFeature('bookings.payment_schedule'), bookings.generateSchedule)
router.patch('/bookings/:id/status', bookings.setStatus)

// invoices
router.get('/invoices', invoices.list)
router.post('/invoices', requireFeature('invoices.create'), invoices.create)
router.get('/invoices/:id', invoices.getOne)
router.patch('/invoices/:id', invoices.update)
router.delete('/invoices/:id', invoices.remove)
router.post('/invoices/:id/payments', requireFeature('invoices.payment_history'), invoices.addPayment)

// expenses (money out — supplier payments; part of the invoices module,
// so it rides on the same plan feature + role permission as invoices)
gate('/expenses', 'invoices.view', 'invoices')
router.get('/expenses', expenses.list)
router.post('/expenses', expenses.create)
router.patch('/expenses/:id', expenses.update)
router.delete('/expenses/:id', expenses.remove)

// quotations
router.get('/quotations', quotations.list)
router.patch('/quotations/:id/status', requireFeature('quotations.send'), quotations.setStatus)
router.delete('/quotations/:id', quotations.remove)

// vouchers
router.get('/vouchers', vouchers.list)
router.post('/vouchers', requireFeature('vouchers.generate'), vouchers.create)
router.get('/vouchers/:id', vouchers.getOne)
router.delete('/vouchers/:id', vouchers.remove)

// gallery / stories
router.get('/stories', stories.list)
router.post('/stories', requireFeature('reviews.collect'), stories.create)
router.patch('/stories/:id/approve', requireFeature('reviews.moderate'), stories.approve)
router.delete('/stories/:id', requireFeature('reviews.moderate'), stories.remove)

// ── follow-ups (the work queue) ──
// /rules is declared before /:id so 'rules' is never read as a task id.
router.get('/tasks', tasks.list)
router.get('/tasks/summary', tasks.summary)
router.get('/tasks/rules', tasks.getRules)
router.patch('/tasks/rules', tasks.updateRules)
router.post('/tasks', tasks.create)
router.patch('/tasks/:id', tasks.update)
router.post('/tasks/:id/complete', tasks.complete)
router.post('/tasks/:id/reopen', tasks.reopen)
router.post('/tasks/:id/snooze', tasks.snooze)
router.delete('/tasks/:id', tasks.remove)

// landing builder
router.get('/landing', landing.get)
router.patch('/landing', landing.update)

export default router
