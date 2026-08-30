import mongoose from 'mongoose'
import { baseModel } from './_plugins.js'

const { Schema } = mongoose

/**
 * Money OUT — a payment the agency made to a supplier/vendor (hotel, DMC,
 * transporter, airline…) or any business spending. Together with the money IN
 * on invoices/bookings this powers the Payments & Ledger module.
 */
const expenseSchema = new Schema({
  code: { type: String, index: true },                  // EXP-YYYYMM-####
  date: String,                                         // 'YYYY-MM-DD'
  category: { type: String, default: 'Supplier' },      // Hotel/Transport/Flights/Activities/Visa/DMC Package/Office/Other
  supplier: String,                                     // who was paid
  description: String,
  amount: { type: Number, default: 0 },
  method: String,                                       // Bank Transfer / UPI / Cash …
  reference: String,                                    // TXN ref
  gstInput: { type: Number, default: 0 },               // GST paid within this amount (input credit)
  package: { type: Schema.Types.ObjectId, ref: 'Package' },
  packageCode: String,                                  // shown without a join
  booking: { type: Schema.Types.ObjectId, ref: 'Booking' },
  note: String,
})

baseModel(expenseSchema)

export const Expense = mongoose.model('Expense', expenseSchema)
export default Expense
