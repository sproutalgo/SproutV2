import 'dotenv/config'
import express from 'express'
import helmet from 'helmet'
import cors from 'cors'
import rateLimit from 'express-rate-limit'

import projectsRouter from './routes/projects.js'
import directoryRouter from './routes/directory.js'
import nominationsRouter from './routes/nominations.js'
import healthRouter   from './routes/health.js'
import uploadRouter   from './routes/upload.js'
import { startSyncJob } from './jobs/syncJob.js'

const app  = express()
const PORT = process.env.PORT || 3001

// ─── Proxy trust ──────────────────────────────────────────────────────────────
// Render (and most PaaS) terminate TLS at a load balancer and forward the real
// client IP in X-Forwarded-For. Trust exactly one proxy hop so express-rate-limit
// keys on the true client IP instead of the proxy's, and stops throwing
// ERR_ERL_UNEXPECTED_X_FORWARDED_FOR. '1' (not `true`) is deliberate: trusting all
// proxies would let a client spoof its IP via a forged X-Forwarded-For and dodge
// the rate limiter.
app.set('trust proxy', 1)

// ─── Security headers ─────────────────────────────────────────────────────────
app.use(helmet())

// ─── CORS ─────────────────────────────────────────────────────────────────────
// Exact-match allowlist from env (production domains), plus a pattern allowance for
// this project's Vercel preview deployments, whose subdomain carries a per-deploy hash
// (e.g. algorand-crowdfund-<hash>-sproutalgos-projects.vercel.app) and so can never be
// listed statically. Set ALLOW_VERCEL_PREVIEWS=false to disable the preview pattern.
const allowedOrigins = (process.env.ALLOWED_ORIGINS || 'http://localhost:5173')
  .split(',')
  .map(o => o.trim())
  .filter(Boolean)

const allowVercelPreviews = process.env.ALLOW_VERCEL_PREVIEWS !== 'false'
// Matches https://<anything>-sproutalgos-projects.vercel.app (your Vercel org's
// preview + production *.vercel.app URLs). Tighten the org slug if it changes.
const vercelPreviewRe = /^https:\/\/[a-z0-9-]+-sproutalgos-projects\.vercel\.app$/i

function isAllowedOrigin(origin) {
  if (allowedOrigins.includes(origin)) return true
  if (allowVercelPreviews && vercelPreviewRe.test(origin)) return true
  return false
}

app.use(cors({
  origin: (origin, cb) => {
    // Allow requests with no origin (server-to-server, health checks)
    if (!origin) return cb(null, true)
    if (isAllowedOrigin(origin)) return cb(null, true)
    cb(new Error(`CORS: origin ${origin} not allowed`))
  },
  methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: [
    'Content-Type',
    'Authorization',
    'x-algo-address',
    'x-algo-signed-txn',
    'x-algo-first-valid',
  ],
}))

// ─── Body parsing ─────────────────────────────────────────────────────────────
app.use(express.json({ limit: '256kb' }))

// ─── Rate limiting ────────────────────────────────────────────────────────────
// Global limiter — 200 requests per minute per IP
app.use(rateLimit({
  windowMs: 60 * 1000,
  max: 200,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, please try again shortly.' },
}))

// Stricter limiter for write operations
const writeLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  message: { error: 'Too many write requests, please try again shortly.' },
})
app.use('/api/projects', (req, res, next) => {
  if (['POST', 'PATCH', 'DELETE'].includes(req.method)) return writeLimiter(req, res, next)
  next()
})
app.use('/api/directory', (req, res, next) => {
  if (['POST', 'PATCH', 'DELETE'].includes(req.method)) return writeLimiter(req, res, next)
  next()
})
app.use('/api/nominations', (req, res, next) => {
  if (['POST', 'PATCH', 'DELETE'].includes(req.method)) return writeLimiter(req, res, next)
  next()
})

// ─── Header size guard ────────────────────────────────────────────────────────
// Reject an oversized x-algo-signed-txn header to prevent memory-exhaustion attacks.
// Size depends on the signature scheme:
//   • Ed25519 / multisig  → a base64 signed txn is only ~400–1,000 bytes.
//   • Falcon-1024 (pqsig) → post-quantum accounts carry a ~1,793-byte public key plus a
//     ~1,230-byte signature, so the raw signed txn is ~3.2 KB and its base64 form ~4.3 KB —
//     ABOVE the old 4,096 cap, which silently rejected every PQ auth with
//     "header exceeds maximum allowed size". We raise the cap to 8 KiB: comfortably above a
//     Falcon-1024 envelope (with headroom for hybrid/larger future schemes) while still far
//     too small to be an exhaustion vector.
const MAX_SIGNED_TXN_HEADER_BYTES = 8192
app.use((req, res, next) => {
  const signedTxn = req.headers['x-algo-signed-txn']
  if (signedTxn && signedTxn.length > MAX_SIGNED_TXN_HEADER_BYTES) {
    return res.status(400).json({ error: 'x-algo-signed-txn header exceeds maximum allowed size' })
  }
  next()
})

// Tighter limiter for image uploads (heavier than JSON writes).
const uploadLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  message: { error: 'Too many uploads, please try again shortly.' },
})

// ─── Routes ───────────────────────────────────────────────────────────────────
app.use('/api/health',      healthRouter)
app.use('/api/projects',    projectsRouter)
app.use('/api/directory',   directoryRouter)
app.use('/api/nominations', nominationsRouter)
app.use('/api/upload',      uploadLimiter, uploadRouter)

// 404 handler
app.use((req, res) => {
  res.status(404).json({ error: `Route ${req.method} ${req.path} not found` })
})

// Global error handler
app.use((err, req, res, next) => {
  console.error(err)
  res.status(500).json({ error: err.message || 'Internal server error' })
})

app.listen(PORT, () => {
  console.log(`✦ Sprout API running on port ${PORT}`)
  console.log(`  Health:   http://localhost:${PORT}/api/health`)
  console.log(`  Projects: http://localhost:${PORT}/api/projects`)
  // ─── Start on-chain state sync job ─────────────────────────────────────────
  // ROLLBACK: comment out the line below. Frontend falls back to algod automatically.
  startSyncJob()
})
