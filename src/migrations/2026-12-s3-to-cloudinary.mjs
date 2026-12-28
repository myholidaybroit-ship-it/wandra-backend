/* ============================================================
   One-time move of already-stored media from the old S3 bucket
   to Cloudinary.

   New uploads go to Cloudinary on their own, but records saved
   before the switch still hold S3 links, which stop working when
   the bucket goes away. This finds every such link in the
   database, copies the file across and updates the record.

   It reads the files through their public links, so it needs no
   AWS keys, but it only works while the bucket is still online.

   Safe to re-run: moved links no longer match, and a file always
   lands on the same Cloudinary name.

   Usage:
     node src/migrations/2026-12-s3-to-cloudinary.mjs           look only, changes nothing
     node src/migrations/2026-12-s3-to-cloudinary.mjs --apply   copy the files and update records

   The old base URL comes from S3_PUBLIC_BASE_URL in .env, or
   pass it as --from=https://bucket.s3.region.amazonaws.com
   ============================================================ */
import 'dotenv/config'
import mongoose from 'mongoose'
import { connectDB } from '../config/db.js'
import { isConfigured, uploadBuffer } from '../services/storage.js'

const APPLY = process.argv.includes('--apply')
const fromArg = process.argv.find((a) => a.startsWith('--from='))?.slice('--from='.length)
const base = (fromArg || process.env.S3_PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '')
const oldPrefix = (process.env.S3_UPLOAD_PREFIX || '').trim().replace(/^\/+|\/+$/g, '')

if (!base) {
  console.error('x No old bucket URL. Set S3_PUBLIC_BASE_URL in .env or pass --from=https://…')
  process.exit(1)
}
if (APPLY && !isConfigured()) {
  console.error('x Cloudinary is not configured. Fill in the CLOUDINARY_* values in .env first.')
  process.exit(1)
}

const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const linkRe = () => new RegExp(`${escaped}/[A-Za-z0-9/_-]+\\.[A-Za-z0-9]+`, 'g')

/** Collect every string field holding an old link, as { path, value }. */
function findLinks(node, path = [], out = []) {
  if (typeof node === 'string') {
    if (linkRe().test(node)) out.push({ path, value: node })
  } else if (Array.isArray(node)) {
    node.forEach((v, i) => findLinks(v, [...path, String(i)], out))
  } else if (node && Object.getPrototypeOf(node) === Object.prototype) {
    for (const [k, v] of Object.entries(node)) findLinks(v, [...path, k], out)
  }
  return out
}

/** Copy one file to Cloudinary, keeping its folder and name. */
async function moveFile(link) {
  const res = await fetch(link, { signal: AbortSignal.timeout(30000) })
  if (!res.ok) throw new Error(`old file returned HTTP ${res.status}`)
  let key = link.slice(base.length + 1)
  if (oldPrefix && key.startsWith(`${oldPrefix}/`)) key = key.slice(oldPrefix.length + 1)
  const parts = key.split('/')
  const name = parts.pop().replace(/\.[^.]+$/, '')
  return uploadBuffer(Buffer.from(await res.arrayBuffer()), {
    contentType: (res.headers.get('content-type') || '').split(';')[0],
    folder: parts.join('/'),
    name,
  })
}

async function main() {
  await connectDB()
  const db = mongoose.connection.db
  console.log(`\n${APPLY ? 'Moving' : 'Looking for'} files stored at ${base}\n`)

  const hits = []
  for (const { name, type } of await db.listCollections().toArray()) {
    if (type === 'view' || name.startsWith('system.')) continue
    let count = 0
    for await (const doc of db.collection(name).find({})) {
      for (const f of findLinks(doc)) { hits.push({ collection: name, _id: doc._id, ...f }); count++ }
    }
    if (count) console.log(`  ${name}: ${count} field${count === 1 ? '' : 's'}`)
  }

  const links = [...new Set(hits.flatMap((h) => h.value.match(linkRe())))]
  console.log(`\n  ${links.length} file(s) used in ${hits.length} field(s)`)

  const moved = new Map()
  const failed = []
  for (let i = 0; i < links.length; i += 5) {
    await Promise.all(links.slice(i, i + 5).map(async (link) => {
      try {
        if (APPLY) {
          moved.set(link, await moveFile(link))
        } else {
          const res = await fetch(link, { method: 'HEAD', signal: AbortSignal.timeout(30000) })
          if (!res.ok) throw new Error(`HTTP ${res.status}`)
          moved.set(link, link)
        }
      } catch (err) { failed.push(`${link}  (${err.message})`) }
    }))
  }

  if (!APPLY) {
    console.log(`  ${moved.size} can still be downloaded, ${failed.length} cannot`)
    failed.forEach((f) => console.log(`    x ${f}`))
    console.log('\nNothing was changed. Run again with --apply to move them.')
    return
  }

  let updated = 0
  let skipped = 0
  for (const h of hits) {
    const next = h.value.replace(linkRe(), (link) => moved.get(link) || link)
    if (next === h.value) continue
    // A key containing a dot cannot be addressed as a path; leave it alone.
    if (h.path.some((k) => k.includes('.'))) { skipped++; continue }
    const path = h.path.join('.')
    // Matching on the old value means an edit made meanwhile is never overwritten.
    const r = await db.collection(h.collection).updateOne({ _id: h._id, [path]: h.value }, { $set: { [path]: next } })
    if (r.modifiedCount) updated++; else skipped++
  }
  console.log(`  ${moved.size} file(s) copied, ${updated} field(s) updated, ${skipped} skipped, ${failed.length} failed`)
  failed.forEach((f) => console.log(`    x ${f}`))
  if (failed.length || skipped) process.exitCode = 1
}

main()
  .catch((err) => { console.error('x Migration failed:', err.message); process.exitCode = 1 })
  .finally(() => mongoose.disconnect())
