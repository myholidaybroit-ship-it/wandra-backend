import mongoose from 'mongoose'
import { baseModel } from './_plugins.js'

const { Schema } = mongoose

/** The vehicle categories offered in the builder's "Cab type" picker. Agencies
 *  may still type their own — this is the suggested list, not a hard enum. */
export const CAB_TYPES = ['Sedan', 'SUV', 'Innova / Crysta', 'Tempo Traveller', 'Mini Bus', 'Bus', 'Luxury', 'Universal']

const cabSchema = new Schema({
  name: { type: String, required: true },
  type: String,                                         // Sedan / SUV / Tempo Traveller …
  acType: { type: String, default: 'AC' },
  capacity: { type: Number, default: 0, min: 0 },       // max people the vehicle seats
  destination: String,
  city: String,
  ratePerKm: Number,
  ratePerDay: Number,
  image: String,
  gallery: { type: [String], default: [] },
  contact: String,
  status: { type: String, enum: ['Active', 'Inactive'], default: 'Active' },
})

baseModel(cabSchema)

export const Cab = mongoose.model('Cab', cabSchema)
export default Cab
