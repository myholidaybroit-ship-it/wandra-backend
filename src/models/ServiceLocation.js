import mongoose from 'mongoose'
import { baseModel, jsonTransform } from './_plugins.js'

const { Schema } = mongoose

/** Season (date-range) prices for a transport route. */
const serviceSeasonSchema = new Schema({
  label: String,
  from: String,
  to: String,
  cost: Number,
  sell: Number,
}, { _id: true })
jsonTransform(serviceSeasonSchema)

const serviceLocationSchema = new Schema({
  name: { type: String, required: true },
  destination: String,
  city: String,
  serviceType: String,
  cabType: String,                                      // Sedan / SUV / Tempo Traveller …
  durationHours: Number,                                // duration is kept in HOURS
  durationMins: Number,                                 // legacy — migrated to hours
  cost: Number,
  sell: Number,
  rates: { type: [serviceSeasonSchema], default: [] },
  description: String,
  image: String,
  gallery: { type: [String], default: [] },
})

baseModel(serviceLocationSchema)

export const ServiceLocation = mongoose.model('ServiceLocation', serviceLocationSchema)
export default ServiceLocation
