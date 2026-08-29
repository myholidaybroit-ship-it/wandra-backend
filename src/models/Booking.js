import mongoose from 'mongoose'
import { baseModel, jsonTransform } from './_plugins.js'

const { Schema } = mongoose

const paymentSchema = new Schema({
  date: String,
  method: String,
  reference: String,
  amount: Number,
}, { _id: true })
jsonTransform(paymentSchema)

/**
 * One instalment of a confirmed trip's payment plan.
 * `percent` is what the agent typed; `amount` is what's actually owed (kept in
 * sync so a later change to the booking value never silently rewrites history).
 */
const installmentSchema = new Schema({
  label: String,                                        // 'Advance', 'Balance', 'Visa fee'…
  percent: Number,
  amount: { type: Number, default: 0 },
  dueDate: String,                                      // 'YYYY-MM-DD'
  status: { type: String, enum: ['Due', 'Paid'], default: 'Due' },
  paidDate: String,
  note: String,
}, { _id: true })
jsonTransform(installmentSchema)

const bookingSchema = new Schema({
  code: { type: String, index: true },                  // BKG-YYYYMM-####
  package: { type: Schema.Types.ObjectId, ref: 'Package' },
  invoice: { type: Schema.Types.ObjectId, ref: 'Invoice' },
  clientName: String,
  travelDate: String,
  status: { type: String, default: 'Active' },          // Active/Confirmed/Cancelled/Completed
  value: { type: Number, default: 0 },
  paid: { type: Number, default: 0 },
  payments: { type: [paymentSchema], default: [] },
  // payment plan for a confirmed trip — generated on booking, editable after
  schedule: { type: [installmentSchema], default: [] },
})

baseModel(bookingSchema)

export const Booking = mongoose.model('Booking', bookingSchema)
export default Booking
