import mongoose from 'mongoose'
import { baseModel } from './_plugins.js'

const { Schema } = mongoose

/**
 * City master — the second level under a destination. Hotels, transport routes
 * and activities are all scoped to a city, so the builder can filter each
 * picker city-wise exactly the way it already filters by destination.
 */
const citySchema = new Schema({
  name: { type: String, required: true },
  destination: String,                                  // parent destination name
  state: String,
  description: String,
  image: String,
  gallery: { type: [String], default: [] },
})

baseModel(citySchema)

citySchema.index({ agency: 1, destination: 1 })

export const City = mongoose.model('City', citySchema)
export default City
