import mongoose from 'mongoose'
import { baseModel, jsonTransform } from './_plugins.js'

const { Schema } = mongoose

/** Season (date-range) prices for an activity / sightseeing ticket. */
const activitySeasonSchema = new Schema({
  label: String,
  from: String,
  to: String,
  cost: Number,                                         // adult buying
  sell: Number,                                         // adult selling
  costChild: Number,
  sellChild: Number,
}, { _id: true })
jsonTransform(activitySeasonSchema)

const activitySchema = new Schema({
  name: { type: String, required: true },
  destination: String,
  city: String,
  category: String,
  durationHours: Number,                                // duration is kept in HOURS
  durationMins: Number,                                 // legacy — migrated to hours
  cost: Number,                                         // adult buying price
  sell: Number,                                         // adult selling price
  costChild: Number,                                    // child buying price
  sellChild: Number,                                    // child selling price
  infantCharge: { type: Number, default: 0 },
  rates: { type: [activitySeasonSchema], default: [] },
  description: String,
  image: String,
  gallery: { type: [String], default: [] },
})

baseModel(activitySchema)

export const Activity = mongoose.model('Activity', activitySchema)
export default Activity
