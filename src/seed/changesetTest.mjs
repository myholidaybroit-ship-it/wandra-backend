/**
 * Aug-2026 change-set suite. Covers the pieces the client asked for that carry
 * real logic rather than layout:
 *
 *   · season-wise (date-range) rates on hotels, activities and transport
 *   · adult / child / infant pricing on activities
 *   · the City master and its city-wise filtering
 *   · durations in hours (with legacy minutes still readable)
 *   · payment schedules on a confirmed trip, and the instalment follow-up
 *
 * Run:  node src/seed/changesetTest.mjs
 */
import { MongoMemoryServer } from 'mongodb-memory-server'
import mongoose from 'mongoose'

const mongod = await MongoMemoryServer.create()
process.env.MONGODB_URI = mongod.getUri('wandra')
process.env.JWT_SECRET = 'test-secret'
process.env.NODE_ENV = 'test'
process.env.SUPER_ADMIN_EMAIL = 'admin@wandra.travel'
process.env.SUPER_ADMIN_PASSWORD = 'wandra@admin'

let pass = 0
const failures = []
const ok = (cond, label) => {
  if (cond) { pass++; console.log('  ok', label) }
  else { failures.push(label); console.error('  x', label) }
}
const section = (t) => console.log(`\n\x1b[1m▐ ${t}\x1b[0m`)

const { connectDB } = await import('../config/db.js')
await connectDB()
const { runSeed } = await import('./seedRunner.js')
await runSeed({ fresh: true, quiet: true })

const { createApp } = await import('../app.js')
const server = createApp().listen(0)
const base = `http://localhost:${server.address().port}`

const req = async (method, path, { token, body } = {}) => {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  return { status: res.status, json: await res.json().catch(() => ({})) }
}
const day = (n) => new Date(Date.now() + n * 86400e3).toISOString().slice(0, 10)

try {
  const { hotelRates, activityRates, seasonFor } = await import('../utils/seasonRates.js')
  const { buildSchedule, allocate, scheduleTotals, nextDue } = await import('../services/paymentSchedule.js')

  /* ────────────────────────────────────────────────────────────
     1. Season rates — pure resolver
     ──────────────────────────────────────────────────────────── */
  section('Season-wise rates pick the row covering the travel date')
  const hotel = {
    buyingPrice: 6000, extraBedAdult: 2000, extraBedChild: 1500, childNoBed: 900,
    rates: [
      { label: 'Shoulder', from: '2026-08-01', to: '2026-11-30', buyingPrice: 7000 },
      { label: 'Peak', from: '2026-12-01', to: '2027-01-15', buyingPrice: 12000, extraBedAdult: 4000 },
      { label: 'New Year block', from: '2026-12-28', to: '2027-01-02', buyingPrice: 18000 },
    ],
  }
  ok(hotelRates(hotel, '2026-09-14').buyingPrice === 7000, 'Aug–Nov trip takes the shoulder rate')
  ok(hotelRates(hotel, '2026-12-10').buyingPrice === 12000, 'December trip takes the peak rate')
  ok(hotelRates(hotel, '2026-12-30').buyingPrice === 18000, 'the narrower New Year block beats the peak season it sits inside')
  ok(hotelRates(hotel, '2027-06-01').buyingPrice === 6000, 'a date outside every season falls back to the default price')
  ok(hotelRates(hotel, '').buyingPrice === 6000, 'no travel date yet ⇒ the default price')
  ok(hotelRates(hotel, '2026-12-10').extraBedAdult === 4000, 'a season can raise the extra-bed rate too')
  ok(hotelRates(hotel, '2026-09-14').extraBedAdult === 2000, 'a season that omits a price inherits the default for it')
  ok(hotelRates(hotel, '2026-12-10').seasonLabel === 'Peak', 'the resolved rate says which season it came from')
  ok(seasonFor(hotel.rates, '2026-11-30')?.label === 'Shoulder', 'season windows are inclusive of their end date')

  section('Activities price adults and children apart')
  const act = {
    cost: 1000, sell: 1400, costChild: 600, sellChild: 800,
    rates: [{ label: 'Winter', from: '2026-12-01', to: '2027-02-28', cost: 1500, sell: 2000, costChild: 900, sellChild: 1200 }],
  }
  const shoulder = activityRates(act, '2026-09-01')
  const winter = activityRates(act, '2026-12-20')
  ok(shoulder.sell === 1400 && shoulder.sellChild === 800, 'off-season activity keeps its adult and child prices')
  ok(winter.sell === 2000 && winter.sellChild === 1200, 'winter season overrides both the adult and the child price')
  ok(winter.sellChild < winter.sell, 'a child is never billed the adult price')

  /* ────────────────────────────────────────────────────────────
     2. Payment schedules — pure engine
     ──────────────────────────────────────────────────────────── */
  section('Payment schedule splits a booking and settles against real money')
  const plan = buildSchedule(100000, { travelDate: day(90), bookingDate: day(0) })
  ok(plan.length === 2, 'the default plan is an advance plus a balance')
  ok(plan.reduce((a, r) => a + r.amount, 0) === 100000, 'instalments always add up to the booking value')
  ok(plan[0].dueDate === day(0), 'the advance is due on the booking date')
  ok(plan[1].dueDate === day(75), 'the balance is due 15 days before departure')

  const rounding = buildSchedule(100001, { travelDate: day(90), bookingDate: day(0) })
  ok(rounding.reduce((a, r) => a + r.amount, 0) === 100001, 'the last row absorbs rounding so nothing is lost')

  const partly = allocate(plan, 30000)
  ok(partly[0].status === 'Paid' && partly[1].status === 'Due', 'instalments settle in order against what was collected')
  ok(scheduleTotals(partly).due === 70000, 'the outstanding total is what is actually left')
  ok(allocate(plan, 29999)[0].status === 'Due', 'a short payment does not settle an instalment')
  ok(nextDue(partly).label === 'Balance before departure', 'the next chase is the first unpaid row')
  ok(scheduleTotals(allocate(plan, 999999)).due === 0, 'over-payment never leaves a row unsettled')

  /* ────────────────────────────────────────────────────────────
     3. The API: city master, hours, and a booking's schedule
     ──────────────────────────────────────────────────────────── */
  const aTok = (await req('POST', '/api/admin/auth/login', { body: { email: 'admin@wandra.travel', password: 'wandra@admin' } })).json.token
  const ag = (await req('POST', '/api/admin/agencies', {
    token: aTok,
    body: { name: 'Change Travels', owner: 'Owner', email: 'owner@change.io', phone: '+91 90000 00002', city: 'Srinagar', password: 'pw-owner' },
  })).json
  await req('POST', `/api/admin/agencies/${ag.id}/activate-pro`, { token: aTok, body: { method: 'UPI', originalPrice: 999, amount: 999, reference: 'R1' } })
  const cTok = (await req('POST', '/api/auth/login', { body: { email: 'owner@change.io', password: 'pw-owner' } })).json.token

  section('City master')
  await req('POST', '/api/destinations', { token: cTok, body: { name: 'Kashmir', location: 'India' } })
  const srinagar = (await req('POST', '/api/cities', { token: cTok, body: { name: 'Srinagar', destination: 'Kashmir' } })).json
  const gulmarg = (await req('POST', '/api/cities', { token: cTok, body: { name: 'Gulmarg', destination: 'Kashmir' } })).json
  ok(srinagar.id && gulmarg.id, 'cities can be created under a destination')
  const cityList = (await req('GET', '/api/cities', { token: cTok })).json
  ok(cityList.items.length === 2 && cityList.items[0].name === 'Gulmarg', 'cities list alphabetically')
  const scoped = (await req('GET', '/api/cities?destination=Kashmir', { token: cTok })).json
  ok(scoped.items.length === 2, 'cities filter by their parent destination')

  section('Masters carry season rates, city and hours')
  const savedHotel = (await req('POST', '/api/hotels', {
    token: cTok,
    body: {
      name: 'Lake View', destination: 'Kashmir', city: 'Srinagar', buyingPrice: 6000,
      extraBedAdult: 2000, extraBedChild: 1500, childNoBed: 900, infantCharge: 0,
      rates: [{ label: 'Peak', from: '2026-12-01', to: '2027-01-15', buyingPrice: 12000, extraBedAdult: 4000 }],
    },
  })).json
  ok(savedHotel.rates?.length === 1 && savedHotel.rates[0].buyingPrice === 12000, 'a hotel stores its season rows')
  ok(savedHotel.city === 'Srinagar', 'a hotel stores its city')
  const byCity = (await req('GET', '/api/hotels?city=Srinagar', { token: cTok })).json
  ok(byCity.items.length === 1, 'hotels filter city-wise')
  ok((await req('GET', '/api/hotels?city=Gulmarg', { token: cTok })).json.items.length === 0, 'a different city returns nothing')

  const savedAct = (await req('POST', '/api/activities', {
    token: cTok,
    body: { name: 'Gondola', destination: 'Kashmir', city: 'Gulmarg', durationHours: 2.5, cost: 1000, sell: 1400, costChild: 600, sellChild: 800 },
  })).json
  ok(savedAct.durationHours === 2.5, 'an activity stores its duration in hours')
  ok(savedAct.sellChild === 800, 'an activity stores a separate child price')

  const savedRoute = (await req('POST', '/api/services', {
    token: cTok,
    body: { name: 'Airport → Hotel', destination: 'Kashmir', city: 'Srinagar', cabType: 'SUV', durationHours: 1, cost: 1200, sell: 1600 },
  })).json
  ok(savedRoute.cabType === 'SUV' && savedRoute.durationHours === 1, 'a transport route stores its cab type and hours')

  const cabTypes = (await req('GET', '/api/config', { token: cTok })).json.cabTypes
  ok(Array.isArray(cabTypes) && cabTypes.includes('Tempo Traveller'), 'the cab-type catalog is served to the builder')

  section('A confirmed trip gets a payment schedule')
  const client = (await req('POST', '/api/clients', { token: cTok, body: { name: 'Asha', phone: '+91 99999 11111', interest: 'Kashmir' } })).json
  const pkg = (await req('POST', '/api/packages', {
    token: cTok,
    body: {
      clientId: client.id, clientName: 'Asha', destination: 'Kashmir', nights: 4, days: 5, startDate: day(60),
      pax: { adults: 2, children: 1, infants: 1, rooms: 1 },
      pricing: { mode: 'Builder', grandTotal: 120000, sellingPrice: 120000, costPrice: 100000, profit: 20000 },
      status: 'Quoted',
    },
  })).json
  const booking = (await req('POST', '/api/bookings/from-package', { token: cTok, body: { packageId: pkg.id } })).json
  ok(booking.schedule?.length === 2, 'a new booking is born with a payment plan')
  ok(booking.schedule.reduce((a, r) => a + r.amount, 0) === 120000, 'the plan covers the whole booking value')
  ok(booking.schedule.every((r) => r.status === 'Due'), 'nothing is settled before a payment lands')

  const invoice = (await req('GET', '/api/invoices', { token: cTok })).json.items[0]
  ok(invoice.items.length === 1, 'the auto invoice bills the trip as ONE consolidated amount')
  ok(invoice.items[0].rate === 120000, 'and that amount is the quote total')

  section('Payments settle instalments; the plan is editable')
  const paid = (await req('POST', `/api/bookings/${booking.id}/payments`, { token: cTok, body: { amount: 36000, method: 'UPI', date: day(0) } })).json
  ok(paid.schedule[0].status === 'Paid', 'the advance settles once its amount is collected')
  ok(paid.schedule[1].status === 'Due', 'the balance stays open')

  const custom = (await req('PATCH', `/api/bookings/${booking.id}/schedule`, {
    token: cTok,
    body: {
      schedule: [
        { label: 'Advance', percent: 30, amount: 36000, dueDate: day(0) },
        { label: 'Second', percent: 40, amount: 48000, dueDate: day(30) },
        { label: 'Final', percent: 30, amount: 36000, dueDate: day(55) },
      ],
    },
  })).json
  ok(custom.schedule.length === 3, 'an agent can re-shape the plan into any number of instalments')
  ok(custom.schedule[0].status === 'Paid' && custom.schedule[1].status === 'Due', 'the rebuilt plan re-settles against money already collected')

  const tasks = (await req('GET', '/api/tasks', { token: cTok })).json.items
  const chase = tasks.find((t) => t.rule === 'booking.installment')
  ok(!!chase, 'the next unpaid instalment gets its own follow-up')
  ok(chase.title.includes('Second'), 'and it chases the instalment that is actually next')

  const regen = (await req('POST', `/api/bookings/${booking.id}/schedule/generate`, { token: cTok, body: {} })).json
  ok(regen.schedule.length === 2, 'the default split can always be rebuilt')

  section('Tenant isolation still holds')
  const ag2 = (await req('POST', '/api/admin/agencies', {
    token: aTok,
    body: { name: 'Other Travels', owner: 'Other', email: 'owner@other.io', phone: '+91 90000 00003', city: 'Delhi', password: 'pw-other' },
  })).json
  // Pro for the second tenant too — otherwise the plan gate answers 402 before
  // the tenant-scoped lookup can prove the booking is invisible (the point here)
  await req('POST', `/api/admin/agencies/${ag2.id}/activate-pro`, { token: aTok, body: { method: 'UPI', originalPrice: 999, amount: 999, reference: 'R2' } })
  const oTok = (await req('POST', '/api/auth/login', { body: { email: 'owner@other.io', password: 'pw-other' } })).json.token
  ok((await req('GET', '/api/cities', { token: oTok })).json.items.length === 0, 'a second tenant sees none of the first tenant cities')
  ok((await req('PATCH', `/api/bookings/${booking.id}/schedule`, { token: oTok, body: { schedule: [] } })).status === 404, 'nor can it rewrite their payment plan')
} catch (err) {
  console.error('\nSuite crashed:', err)
  failures.push('suite crashed')
}

console.log('\n════════════════════════════════════════════════')
if (failures.length) {
  console.log(`\x1b[31mFAIL\x1b[0m — ${pass} passed, ${failures.length} failed`)
  failures.forEach((f) => console.log('  -', f))
} else {
  console.log(`\x1b[32mOK ALL CHANGE-SET CHECKS PASSED\x1b[0m — ${pass} passed`)
}
server.close()
await mongoose.disconnect()
await mongod.stop()
process.exit(failures.length ? 1 : 0)
