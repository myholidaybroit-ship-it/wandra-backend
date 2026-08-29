/* ============================================================
   One-time migration for the Aug-2026 client change set.

     1. Activity / transport durations move from MINUTES to HOURS.
     2. The City master is backfilled from the city names already
        typed on hotels, transport routes and activities.
     3. Cabs with no `type` fall back to 'Universal' so the new
        cab-type filter never hides them.

   Safe to re-run: every step is idempotent.

   Usage:  node src/migrations/2026-08-durations-and-cities.mjs
   ============================================================ */
import 'dotenv/config'
import mongoose from 'mongoose'
import { connectDB } from '../config/db.js'
import Activity from '../models/Activity.js'
import ServiceLocation from '../models/ServiceLocation.js'
import Hotel from '../models/Hotel.js'
import Cab from '../models/Cab.js'
import City from '../models/City.js'

const round2 = (n) => Math.round(n * 100) / 100

async function minsToHours(Model, label) {
  const docs = await Model.find({ durationMins: { $gt: 0 }, $or: [{ durationHours: null }, { durationHours: { $exists: false } }, { durationHours: 0 }] })
  for (const d of docs) {
    d.durationHours = round2(Number(d.durationMins) / 60)
    await d.save()
  }
  console.log(`  ${label}: converted ${docs.length} duration${docs.length === 1 ? '' : 's'} to hours`)
}

async function backfillCities() {
  const seen = new Map()      // `${agency}|${city}` → { agency, name, destination }
  const collect = async (Model) => {
    const rows = await Model.find({ city: { $nin: [null, ''] } }).select('agency city destination')
    for (const r of rows) {
      const name = String(r.city).trim()
      if (!name) continue
      const key = `${r.agency}|${name.toLowerCase()}`
      if (!seen.has(key)) seen.set(key, { agency: r.agency, name, destination: r.destination || '' })
    }
  }
  await collect(Hotel); await collect(ServiceLocation); await collect(Activity)

  let made = 0
  for (const c of seen.values()) {
    const exists = await City.findOne({ agency: c.agency, name: new RegExp(`^${c.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') })
    if (exists) continue
    await City.create(c)
    made++
  }
  console.log(`  cities: created ${made} from existing master data (${seen.size} distinct)`)
}

async function defaultCabTypes() {
  const r = await Cab.updateMany({ $or: [{ type: null }, { type: '' }, { type: { $exists: false } }] }, { $set: { type: 'Universal' } })
  console.log(`  cabs: defaulted ${r.modifiedCount} cab type${r.modifiedCount === 1 ? '' : 's'} to Universal`)
}

async function main() {
  await connectDB()
  console.log('Migrating…')
  await minsToHours(Activity, 'activities')
  await minsToHours(ServiceLocation, 'transport routes')
  await backfillCities()
  await defaultCabTypes()
  console.log('Done.')
  await mongoose.disconnect()
}

main().catch((e) => { console.error(e); process.exit(1) })
