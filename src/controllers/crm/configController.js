import { asyncHandler } from '../../utils/asyncHandler.js'
import Plan from '../../models/Plan.js'
import { PREVIEW_THEMES, CATEGORY_GROUPS } from '../../config/appConfig.js'
import { planCardShape } from '../../config/planCatalog.js'
import { ROLE_MODULES } from '../../config/features.js'
import { crudFactory } from '../crudFactory.js'
import ItineraryTemplate from '../../models/ItineraryTemplate.js'
import { CAB_TYPES } from '../../models/Cab.js'
import { DEFAULT_SCHEDULE_TEMPLATE } from '../../services/paymentSchedule.js'

/** GET /api/config — platform config the CRM needs (themes, category groups, plan cards). */
export const config = asyncHandler(async (req, res) => {
  const plans = await Plan.find().sort('price')
  res.json({
    categoryGroups: CATEGORY_GROUPS,
    previewThemes: PREVIEW_THEMES,
    plans: plans.map(planCardShape),
    // the role-permission catalog (labels + descriptions) so the CRM's Roles
    // matrix is driven by the same list the admin panel edits
    roleModules: ROLE_MODULES,
    // vehicle categories offered in the builder's cab-type picker
    cabTypes: CAB_TYPES,
    // the split a new booking's payment plan starts from
    paymentScheduleTemplate: DEFAULT_SCHEDULE_TEMPLATE,
  })
})

/** Tenant-scoped CRUD for reusable itinerary day-templates. */
export const itineraryTemplates = crudFactory(ItineraryTemplate, { searchable: ['name', 'activity', 'destination', 'city'], filters: ['destination', 'city'] })
