import mongoose from 'mongoose'
import { baseModel, jsonTransform } from './_plugins.js'

const { Schema } = mongoose

/** One date-range (season) price row. A blank price falls back to the hotel's
 *  own flat field, so a season can override just the room rate if it wants. */
const hotelSeasonSchema = new Schema({
  label: String,                                        // 'Peak — Dec 26 → Jan 27'
  from: String,                                         // 'YYYY-MM-DD'
  to: String,
  buyingPrice: Number,
  extraBedAdult: Number,
  extraBedChild: Number,
  childNoBed: Number,
  infantCharge: Number,
}, { _id: true })
jsonTransform(hotelSeasonSchema)

const hotelSchema = new Schema({
  name: { type: String, required: true },
  destination: String,
  city: String,
  address: String,
  phone: String,
  email: String,
  rating: { type: Number, default: 3 },
  // default ("off-season") prices — used whenever no season row covers the date
  buyingPrice: Number,
  extraBedAdult: Number,
  extraBedChild: Number,
  childNoBed: Number,
  infantCharge: { type: Number, default: 0 },           // usually 0 — infants stay free
  rates: { type: [hotelSeasonSchema], default: [] },    // season-wise overrides
  roomTypes: String,
  description: String,
  image: String,
  gallery: { type: [String], default: [] },
})

baseModel(hotelSchema)

export const Hotel = mongoose.model('Hotel', hotelSchema)
export default Hotel
