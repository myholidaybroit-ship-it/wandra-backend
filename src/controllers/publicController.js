import { asyncHandler } from '../utils/asyncHandler.js'
import { ApiError } from '../utils/ApiError.js'
import { clientCode } from '../utils/codes.js'
import Agency from '../models/Agency.js'
import Package from '../models/Package.js'
import Invoice from '../models/Invoice.js'
import Voucher from '../models/Voucher.js'
import Landing from '../models/Landing.js'
import Story from '../models/Story.js'
import Client from '../models/Client.js'
import User from '../models/User.js'
import Destination from '../models/Destination.js'
import City from '../models/City.js'
import Hotel from '../models/Hotel.js'
import Cab from '../models/Cab.js'
import Activity from '../models/Activity.js'
import ServiceLocation from '../models/ServiceLocation.js'
import AssignmentConfig from '../models/AssignmentConfig.js'
import DemoRequest from '../models/DemoRequest.js'
import { computePricing } from '../services/pricing.js'
import { runAssignment } from '../services/assignment.js'
import { uploadIfDataUrl } from '../services/storage.js'
import { cleanLogo } from '../utils/brand.js'
import { trialState } from '../services/trial.js'

/** Public brand snapshot for client-facing documents. */
const DEFAULT_INVOICE_SETTINGS = {
  defaultGst: 18,
  defaultDue: 15,
  type: 'Non-GST',
  terms: 'Payable within 15 days. 50% advance to confirm booking.',
  footer: 'Thank you for travelling with us.',
}
const brand = (a) => a && ({
  name: a.name, legalName: a.legalName, logo: cleanLogo(a.logo), email: a.email, phone: a.phone,
  website: a.website, address: a.address, gstin: a.gstin, currency: a.currency, bank: a.bank,
  invoiceSettings: { ...DEFAULT_INVOICE_SETTINGS, ...(a.invoiceSettings?.toObject?.() || a.invoiceSettings || {}) },
  docBlocks: a.docBlocks || [],   // policies & payment blocks ticked for PDF display
  paymentQr: a.paymentQr || '',   // the agency's OWN UPI QR (never Wandra's billing details)
})

const slugify = (v) => String(v || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
const requirePublicAccess = (agency, feature) => {
  if (!agency || agency.status !== 'active' || trialState(agency).expired) throw ApiError.notFound('Resource not found')
  if (agency.features?.[feature] !== true) throw ApiError.notFound('Resource not found')
}
const escRx = (v) => String(v || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
async function findAgencyByPublicSlug(slug) {
  const landing = await Landing.findOne({ slug })
  if (landing) return Agency.findById(landing.agency)
  const byCode = await Agency.findOne({ code: new RegExp(`^${escRx(slug)}$`, 'i') })
  if (byCode) return byCode
  const agencies = await Agency.find({}).select('name code logo email phone website address gstin currency bank invoiceSettings')
  return agencies.find((a) => slugify(a.name) === slugify(slug)) || null
}

/* No public plans endpoint — pricing is only shown inside the CRM after onboarding. */

/** GET /api/public/itinerary/:code — itinerary render used for PDF export & internal preview. */
export const itinerary = asyncHandler(async (req, res) => {
  const pkg = await Package.findOne({ code: req.params.code }).sort('-createdAt')
  if (!pkg) throw ApiError.notFound('Itinerary not found')
  const [agency, destinations, cities, hotels, cabs, activities, serviceLocations] = await Promise.all([
    Agency.findById(pkg.agency),
    Destination.find({ agency: pkg.agency }).select('name location image gallery'),
    City.find({ agency: pkg.agency }).select('name destination image gallery'),
    Hotel.find({ agency: pkg.agency }).select('name destination city rating description image gallery roomTypes buyingPrice extraBedAdult extraBedChild childNoBed infantCharge rates'),
    Cab.find({ agency: pkg.agency }).select('name type acType capacity destination city image gallery contact ratePerDay ratePerKm'),
    Activity.find({ agency: pkg.agency }).select('name destination city category description image gallery sell cost sellChild costChild durationHours durationMins rates'),
    ServiceLocation.find({ agency: pkg.agency }).select('name destination city serviceType cabType description image gallery sell cost durationHours durationMins rates'),
  ])
  requirePublicAccess(agency, 'pdf.export')
  res.json({
    package: { ...pkg.toJSON(), computed: computePricing(pkg.toObject()) },
    agency: brand(agency),
    masters: { destinations, cities, hotels, cabs, activities, serviceLocations },
  })
})

/** GET /api/public/invoice/:code */
export const invoice = asyncHandler(async (req, res) => {
  const inv = await Invoice.findOne({ code: req.params.code }).sort('-createdAt')
  if (!inv) throw ApiError.notFound('Invoice not found')
  const agency = await Agency.findById(inv.agency)
  requirePublicAccess(agency, 'invoices.pdf')
  res.json({ invoice: inv.toJSON(), agency: brand(agency) })
})

/** GET /api/public/voucher/:id */
export const voucher = asyncHandler(async (req, res) => {
  const v = await Voucher.findById(req.params.id)
  if (!v) throw ApiError.notFound('Voucher not found')
  const agency = await Agency.findById(v.agency)
  requirePublicAccess(agency, 'vouchers.pdf')
  res.json({ voucher: v.toJSON(), agency: brand(agency) })
})

/** GET /api/public/site/:slug — a published lead-capture landing page. */
export const site = asyncHandler(async (req, res) => {
  const landing = await Landing.findOne({ slug: req.params.slug })
  if (!landing || !landing.published) throw ApiError.notFound('Site not found')
  const agency = await Agency.findById(landing.agency)
  requirePublicAccess(agency, 'landing.publish')
  const site = landing.toJSON()
  if (site.header) site.header.logo = cleanLogo(site.header.logo)   // header mirrors the agency logo, never the Wandra placeholder
  res.json({ landing: site, agency: brand(agency) })
})

/** POST /api/public/site/:slug/lead — submit an enquiry from a landing page. */
export const submitLead = asyncHandler(async (req, res) => {
  const landing = await Landing.findOne({ slug: req.params.slug })
  if (!landing || !landing.published) throw ApiError.notFound('Site not found')
  const agencyId = landing.agency
  const agency = await Agency.findById(agencyId)
  requirePublicAccess(agency, 'landing.lead_form')
  if (agency.features?.['crm.create'] !== true) throw ApiError.paymentRequired('Lead capture is not enabled for this agency.')
  const clientLimit = agency.limits?.clients
  if (clientLimit !== -1) {
    if (!Number.isInteger(Number(clientLimit)) || Number(clientLimit) < 0) throw ApiError.paymentRequired('Lead limit is not configured.')
    if (await Client.countDocuments({ agency: agencyId }) >= Number(clientLimit)) throw ApiError.paymentRequired('This agency has reached its lead limit.')
  }
  const body = req.body || {}

  const draft = {
    name: body.name, email: body.email, phone: body.phone, city: body.fromCity,
    interest: body.destination, source: body.source || 'Landing Page',
    budget: body.budget,
    query: {
      startDate: body.startDate, days: body.days, adults: body.adults, children: body.children,
      fromCity: body.fromCity, comments: body.comments,
    },
  }

  const [cfg, activeUsers] = await Promise.all([
    AssignmentConfig.findOne({ agency: agencyId }),
    User.find({ agency: agencyId, status: 'Active' }).select('name'),
  ])
  const assignmentEnabled = agency.features?.['team.lead_assignment'] === true && agency.features?.['team.round_robin'] === true
  const { assignee, via } = assignmentEnabled ? runAssignment(cfg, activeUsers.map((u) => u.name), draft) : { assignee: '', via: '' }
  if (assignmentEnabled && cfg) await cfg.save()

  const code = await clientCode(agencyId)
  await Client.create({
    ...draft, agency: agencyId, code, tripStatus: 'New Query',
    query: { ...draft.query, assignee, assignedVia: via },
  })
  res.status(201).json({ ok: true, message: landing.form?.successMsg || 'Thanks! We will be in touch shortly.' })
})

/** GET /api/public/stories/:slug — an agency's published testimonials. */
export const publicStories = asyncHandler(async (req, res) => {
  const agency = await findAgencyByPublicSlug(req.params.slug)
  if (!agency) throw ApiError.notFound('Agency not found')
  requirePublicAccess(agency, 'reviews.public_gallery')
  const stories = await Story.find({ agency: agency._id, status: 'Published' }).sort('-createdAt')
  res.json({ agency: brand(agency), stories })
})

/** POST /api/public/stories/:slug — submit a traveler story (pending moderation). */
export const submitStory = asyncHandler(async (req, res) => {
  const agency = await findAgencyByPublicSlug(req.params.slug)
  if (!agency) throw ApiError.notFound('Agency not found')
  requirePublicAccess(agency, 'reviews.collect')
  if (req.body.image && agency.features?.['reviews.photos'] !== true) throw ApiError.paymentRequired('Review photos are not enabled for this agency.')
  const image = await uploadIfDataUrl(req.body.image, { folder: `agencies/${agency._id}/stories` })
  await Story.create({
    agency: agency._id, status: 'Pending',
    client: req.body.client, rating: req.body.rating || 5, text: req.body.text, image,
    date: new Date().toLocaleString('en-US', { month: 'long', year: 'numeric' }),
  })
  res.status(201).json({ ok: true, message: 'Thank you for sharing your story!' })
})

/** POST /api/public/trial — collect a public free-trial request for admin follow-up. */
export const submitTrial = asyncHandler(async (req, res) => {
  const body = req.body || {}
  if (!body.name || !body.agencyName || !body.phone) throw ApiError.badRequest('Name, agency name and phone are required')
  const details = [
    body.city ? `City: ${body.city}` : '',
    body.website ? `Website: ${body.website}` : '',
    body.teamSize ? `Team size: ${body.teamSize}` : '',
    body.note ? `Notes: ${body.note}` : '',
  ].filter(Boolean).join('\n')
  await DemoRequest.create({
    name: body.name,
    agencyName: body.agencyName,
    phone: body.phone,
    email: body.email || '',
    status: 'pending',
    note: details || 'Free trial request from website',
  })
  res.status(201).json({ ok: true, message: 'Thanks! We will contact you to activate your free trial.' })
})

/** GET /api/public/img?u=<url> — CORS-safe image proxy for client-side PDF capture.
    Remote hosts (Cloudinary uploads, stock photos) don't always send CORS headers, which
    leaves blank boxes in html2canvas output; this streams the image same-origin.
    Guarded against SSRF: http(s) only, no localhost / private-network hosts. */
export const imageProxy = asyncHandler(async (req, res) => {
  const raw = String(req.query.u || '')
  let url
  try { url = new URL(raw) } catch { throw ApiError.badRequest('Invalid image URL') }
  if (!/^https?:$/.test(url.protocol)) throw ApiError.badRequest('Only http(s) images are allowed')
  if (/^(localhost|127\.|0\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|\[)/i.test(url.hostname)) {
    throw ApiError.badRequest('Host not allowed')
  }
  const upstream = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(10000) })
  const type = upstream.headers.get('content-type') || ''
  if (!upstream.ok || !type.startsWith('image/')) throw ApiError.badRequest('Not an image')
  res.set('Content-Type', type)
  res.set('Cache-Control', 'public, max-age=86400')
  res.send(Buffer.from(await upstream.arrayBuffer()))
})
