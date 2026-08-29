import mongoose from 'mongoose'
import { jsonTransform } from './_plugins.js'

const { Schema } = mongoose

/* Platform-owned settings. The support document is a singleton managed by the
   super-admin and is deliberately separate from each agency's profile. */
const platformSettingsSchema = new Schema({
  key: { type: String, unique: true, default: 'support' },
  companyName: { type: String, default: process.env.SUPPORT_COMPANY_NAME || 'Wandra', trim: true },
  email: { type: String, default: process.env.SUPPORT_EMAIL || '', trim: true },
  phone: { type: String, default: process.env.SUPPORT_PHONE || '', trim: true },
  whatsapp: { type: String, default: process.env.SUPPORT_WHATSAPP || '', trim: true },
  hours: { type: String, default: process.env.SUPPORT_HOURS || 'Mon-Sat, 10am-7pm IST', trim: true },
  description: { type: String, default: 'We are one message away.', trim: true },
  paymentAccountName: { type: String, default: process.env.BILLING_ACCOUNT_NAME || '', trim: true },
  paymentBankName: { type: String, default: process.env.BILLING_BANK_NAME || '', trim: true },
  paymentBranch: { type: String, default: process.env.BILLING_BRANCH || '', trim: true },
  paymentAccountType: { type: String, default: process.env.BILLING_ACCOUNT_TYPE || '', trim: true },
  paymentAccountNumber: { type: String, default: process.env.BILLING_ACCOUNT_NUMBER || '', trim: true },
  paymentIfsc: { type: String, default: process.env.BILLING_IFSC || '', trim: true },
  paymentQr: { type: String, default: process.env.BILLING_QR_URL || '', trim: true },
  updatedBy: { type: Schema.Types.ObjectId, ref: 'AdminUser' },
}, { timestamps: true })

jsonTransform(platformSettingsSchema)

export const PlatformSettings = mongoose.model('PlatformSettings', platformSettingsSchema)
export default PlatformSettings
