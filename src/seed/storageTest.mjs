/* ============================================================
   Media storage test. Runs the real Cloudinary SDK against a
   small local stand-in server, so it needs no account and sends
   nothing over the internet. Covers uploads, documents, failure
   handling and the S3 → Cloudinary move.

   Usage:  node src/seed/storageTest.mjs
   ============================================================ */
import http from 'node:http'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { MongoMemoryServer } from 'mongodb-memory-server'
import mongoose from 'mongoose'

let pass = 0, fail = 0
const ok = (cond, name) => { cond ? pass++ : fail++; console.log(`  ${cond ? '✓' : '✗ FAIL'} ${name}`) }

const SECRET = 'test-secret'
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')
const dataUrl = (type, buf) => `data:${type};base64,${buf.toString('base64')}`

// ── stand-in for both api.cloudinary.com and the old bucket ──
const uploads = []
let rejectNext = false
const server = http.createServer((req, res) => {
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    if (req.url.startsWith('/bucket/')) {
      if (req.url.includes('gone')) { res.writeHead(404); return res.end() }
      res.writeHead(200, { 'Content-Type': 'image/png' })
      return res.end(req.method === 'HEAD' ? undefined : PNG)
    }
    const body = Buffer.concat(chunks)
    const text = body.toString('latin1')
    const fields = Object.fromEntries([...text.matchAll(/name="([^"]+)"\r\n\r\n([^\r]*)\r\n/g)].map((m) => [m[1], m[2]]))
    const kind = req.url.split('/').at(-2)
    res.setHeader('Content-Type', 'application/json')
    if (rejectNext) {
      rejectNext = false
      res.writeHead(401)
      return res.end(JSON.stringify({ error: { message: 'unknown api_key 12345' } }))
    }
    const signed = `folder=${fields.folder}&public_id=${fields.public_id}&timestamp=${fields.timestamp}`
    const validSignature = createHash('sha1').update(signed + SECRET).digest('hex') === fields.signature
    uploads.push({ ...fields, kind, url: req.url, validSignature, hasPng: body.includes(PNG) })
    const id = `${fields.folder}/${fields.public_id}`
    res.end(JSON.stringify({ secure_url: `https://res.cloudinary.com/testcloud/${kind}/upload/v1/${id}${kind === 'image' ? '.png' : ''}` }))
  })
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const origin = `http://127.0.0.1:${server.address().port}`

// The SDK reads its server address once, on import, so this must come first.
process.env.CLOUDINARY_URL = `cloudinary://x:y@z?upload_prefix=${origin}`
for (const k of ['CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET', 'CLOUDINARY_FOLDER']) delete process.env[k]
const { isConfigured, uploadDataUrl, uploadDeep } = await import('../services/storage.js')

const runMove = (uri, ...args) => new Promise((resolve) => {
  const child = spawn(process.execPath, [fileURLToPath(new URL('../migrations/2026-12-s3-to-cloudinary.mjs', import.meta.url)), ...args], {
    env: { ...process.env, MONGODB_URI: uri, S3_PUBLIC_BASE_URL: `${origin}/bucket`, S3_UPLOAD_PREFIX: 'oldprefix' },
  })
  let out = ''
  child.stdout.on('data', (d) => { out += d }); child.stderr.on('data', (d) => { out += d })
  child.on('close', (code) => resolve({ code, out }))
})

let mongod
try {
  console.log('\nWithout keys')
  ok(!isConfigured(), 'reports not configured')
  ok(await uploadDataUrl(dataUrl('image/png', PNG)) === dataUrl('image/png', PNG), 'falls back to the inline image')

  process.env.CLOUDINARY_CLOUD_NAME = ' testcloud '   // stray spaces from a dashboard paste
  process.env.CLOUDINARY_API_KEY = '12345'
  process.env.CLOUDINARY_API_SECRET = SECRET

  console.log('\nUploads')
  ok(isConfigured(), 'reports configured once the three keys are set')
  const img = await uploadDataUrl(dataUrl('image/png', PNG), { folder: 'agencies/a1/logo' })
  const first = uploads.at(-1)
  ok(first.url === '/v1_1/testcloud/image/upload', 'image goes to the right cloud as an image')
  ok(first.folder === 'wandra/agencies/a1/logo' && first.validSignature && first.hasPng, 'folder, signature and file content are correct')
  ok(img.startsWith('https://res.cloudinary.com/testcloud/image/upload/'), 'returns the public https URL')

  for (const [type, ext] of [['application/pdf', 'pdf'], ['application/msword', 'doc'], ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'docx']]) {
    const url = await uploadDataUrl(dataUrl(type, Buffer.from('file')), { folder: 'agencies/a1/client-docs' })
    ok(uploads.at(-1).kind === 'raw' && url.endsWith(`.${ext}`), `${ext} is stored as a raw file and keeps its extension`)
  }

  const before = uploads.length
  ok(await uploadDataUrl('https://example.com/a.jpg') === 'https://example.com/a.jpg' && uploads.length === before, 'existing links are left alone')
  const deep = await uploadDeep({ a: [{ shot: dataUrl('image/png', PNG) }], n: 3 }, { folder: 'agencies/a1/packages' })
  ok(deep.a[0].shot.startsWith('https://res.cloudinary.com/') && deep.n === 3, 'nested package images are uploaded')

  console.log('\nFailure')
  rejectNext = true
  const err = await uploadDataUrl(dataUrl('image/png', PNG)).catch((e) => e)
  ok(err.status === 502 && !/12345/.test(err.message), 'a rejected upload gives a clean error without account details')

  console.log('\nMoving old S3 files')
  mongod = await MongoMemoryServer.create()
  const uri = mongod.getUri('wandra')
  await mongoose.connect(uri)
  const db = mongoose.connection.db
  const logo = `${origin}/bucket/oldprefix/agencies/a1/logo/abc_-1.png`
  const gone = `${origin}/bucket/oldprefix/agencies/a1/hotels/gone.png`
  await db.collection('agencies').insertOne({ name: 'A', logo, features: { 'dashboard.view': true } })
  await db.collection('hotels').insertOne({ image: gone, gallery: ['https://example.com/x.jpg', logo] })
  const read = async () => [await db.collection('agencies').findOne(), await db.collection('hotels').findOne()]

  const original = JSON.stringify(await read())
  const count = uploads.length
  const look = await runMove(uri)
  ok(look.code === 0 && look.out.includes('2 file(s) used in 3 field(s)') && look.out.includes('1 can still be downloaded, 1 cannot'), 'look-only run reports what it found')
  ok(JSON.stringify(await read()) === original && uploads.length === count, 'look-only run changes nothing')

  const moved = await runMove(uri, '--apply')
  const [agency, hotel] = await read()
  const expected = 'https://res.cloudinary.com/testcloud/image/upload/v1/wandra/agencies/a1/logo/abc_-1.png'
  ok(agency.logo === expected && hotel.gallery[1] === expected, 'records now point at Cloudinary, including inside lists')
  ok(uploads.length === count + 1, 'a file used twice is copied once')
  ok(hotel.image === gone && moved.code === 1, 'a file that could not be read keeps its old link and is reported')
  ok(hotel.gallery[0] === 'https://example.com/x.jpg' && agency.features['dashboard.view'] === true, 'everything else is untouched')
} finally {
  await mongoose.disconnect()
  await mongod?.stop()
  server.close()
}

console.log(`\n${pass} passed, ${fail} failed\n`)
process.exit(fail ? 1 : 0)
