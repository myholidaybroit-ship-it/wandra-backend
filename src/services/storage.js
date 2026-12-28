import { v2 as cloudinary } from 'cloudinary'
import { nanoid } from 'nanoid'
import { ApiError } from '../utils/ApiError.js'

/**
 * Cloudinary storage — uploads images/documents and returns a public URL.
 * Everything (agency logos, destination/hotel photos, client docs, payment
 * proofs, story photos) is stored as a URL, so it maps everywhere the app
 * already reads that field.
 *
 * Env: CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET,
 *      CLOUDINARY_FOLDER (optional, top-level folder; default "wandra").
 */
const env = (name) => (process.env[name] || '').trim()
const trimSlashes = (s) => s.replace(/^\/+|\/+$/g, '')

const credentials = () => ({
  cloud_name: env('CLOUDINARY_CLOUD_NAME'),
  api_key: env('CLOUDINARY_API_KEY'),
  api_secret: env('CLOUDINARY_API_SECRET'),
})

/** True when the Cloudinary credentials are configured. */
export function isConfigured() {
  return Object.values(credentials()).every(Boolean)
}

/** Files Cloudinary keeps byte-for-byte; their public id must carry the extension. */
const RAW_EXT = {
  'application/pdf': 'pdf',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
}

/** Parse a `data:<mime>;base64,<data>` URL. */
function parseDataUrl(dataUrl) {
  const m = /^data:([^;,]+)(;base64)?,(.*)$/s.exec(dataUrl || '')
  if (!m) return null
  const contentType = m[1] || 'application/octet-stream'
  const buffer = m[2] ? Buffer.from(m[3], 'base64') : Buffer.from(decodeURIComponent(m[3]), 'utf8')
  return { contentType, buffer }
}

/**
 * Upload raw bytes to Cloudinary and return the public https URL. Images go in
 * as images; PDFs and Word files go in as raw files, so they are never altered.
 */
export async function uploadBuffer(buffer, { contentType = '', folder = 'uploads', name = nanoid(16) } = {}) {
  const type = contentType.toLowerCase()
  const isImage = type.startsWith('image/')
  const safeFolder = trimSlashes(String(folder).replace(/[^a-z0-9/_-]/gi, ''))
  const root = trimSlashes(env('CLOUDINARY_FOLDER') || 'wandra')

  cloudinary.config({ ...credentials(), secure: true })
  try {
    const result = await new Promise((resolve, reject) => {
      cloudinary.uploader.upload_stream({
        resource_type: isImage ? 'image' : 'raw',
        folder: [root, safeFolder].filter(Boolean).join('/'),
        public_id: isImage ? name : `${name}.${RAW_EXT[type] || 'bin'}`,
        timeout: 60000,
      }, (err, res) => (err ? reject(err) : resolve(res))).end(buffer)
    })
    return result.secure_url
  } catch (err) {
    // Cloudinary's own message can name the account, so it stays in the server log.
    console.error(`x Cloudinary upload failed (${err?.http_code || 'network'}): ${err?.message || err}`)
    throw new ApiError(502, 'File upload failed. Please try again.')
  }
}

/**
 * Upload a base64 data-URL to Cloudinary and return its public URL.
 *  - If it's already an http(s) URL, it's returned unchanged (idempotent).
 *  - If it's not a data-URL, it's returned as-is.
 *  - If Cloudinary isn't configured, the data-URL is returned unchanged (dev
 *    fallback), so the app keeps working without cloud storage.
 */
export async function uploadDataUrl(dataUrl, { folder = 'uploads' } = {}) {
  if (typeof dataUrl !== 'string' || !dataUrl) return dataUrl
  if (/^https?:\/\//i.test(dataUrl)) return dataUrl
  const parsed = parseDataUrl(dataUrl)
  if (!parsed) return dataUrl
  if (!isConfigured()) return dataUrl
  return uploadBuffer(parsed.buffer, { contentType: parsed.contentType, folder })
}

/** Upload only if the value is a data-URL; otherwise return it untouched. */
export async function uploadIfDataUrl(value, opts) {
  if (typeof value === 'string' && value.startsWith('data:')) return uploadDataUrl(value, opts)
  return value
}

/**
 * Recursively walk an object/array and replace any base64 data-URL strings with
 * Cloudinary URLs. Used on free-form payloads (e.g. the package builder) so a
 * data-URL can never be persisted raw, no matter how deeply nested.
 */
export async function uploadDeep(value, opts) {
  if (typeof value === 'string') return uploadIfDataUrl(value, opts)
  if (Array.isArray(value)) return Promise.all(value.map((v) => uploadDeep(v, opts)))
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) out[k] = await uploadDeep(v, opts)
    return out
  }
  return value
}
