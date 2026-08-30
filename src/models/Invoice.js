import mongoose from 'mongoose'
import { baseModel, jsonTransform } from './_plugins.js'

const { Schema } = mongoose

const itemSchema = new Schema({
  description: String,
  qty: { type: Number, default: 1 },
  rate: { type: Number, default: 0 },
  tax: { type: Number, default: 0 },                    // percent
}, { _id: false })

const paymentSchema = new Schema({
  date: String,
  method: String,
  reference: String,
  amount: Number,
}, { _id: true })
jsonTransform(paymentSchema)

const invoiceSchema = new Schema({
  code: { type: String, index: true },                  // INV-YYYYMM-####
  client: { type: Schema.Types.ObjectId, ref: 'Client' },
  clientName: String,
  type: { type: String, default: 'Booking' },
  package: { type: Schema.Types.ObjectId, ref: 'Package' },
  booking: { type: Schema.Types.ObjectId, ref: 'Booking' },
  issueDate: String,
  dueDate: String,
  status: { type: String, default: 'Draft' },           // Draft/Unpaid/Partial/Paid/Cancelled
  gst: { type: Boolean, default: false },
  gstPercent: { type: Number, default: 0 },             // shown as its own "GST (x%)" line
  gstAmount: { type: Number, default: null },           // exact amount override (from the quote builder)
  tcs: { type: Boolean, default: false },               // TCS collected at source (govt requirement)
  tcsPercent: { type: Number, default: 2 },             // shown as its own "TCS (x%)" line
  tcsAmount: { type: Number, default: null },           // exact amount override (from the quote builder)
  items: { type: [itemSchema], default: [] },
  payments: { type: [paymentSchema], default: [] },
})

baseModel(invoiceSchema)

export const Invoice = mongoose.model('Invoice', invoiceSchema)
export default Invoice
