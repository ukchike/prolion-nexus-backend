require('dotenv').config()
const express = require('express')
const cors = require('cors')
const statementsRouter = require('./routes/statements')
const categoriseRouter = require('./routes/categorise')
const assistantRouter = require('./routes/assistant')
const teamRouter = require('./routes/team')
const invoicesRouter = require('./routes/invoices')
const billingRouter = require('./routes/billing')
const fxRouter = require('./routes/fx')
const { refreshRatesIfDue } = require('./lib/fxRates')
const { generalLimiter, deepHealthLimiter } = require('./middleware/rateLimiters')
const { getProvider, probeProvider } = require('./lib/aiProvider')
const { isEmailConfigured } = require('./lib/emailProvider')

const app = express()
const PORT = process.env.PORT || 4000

// Render (and most PaaS hosts) sit the app behind a reverse proxy —
// without this, req.ip resolves to the proxy's own address, and every
// caller would share one rate-limit bucket. Trusting exactly one hop
// (the platform's own edge, not arbitrary client-supplied headers) is
// the standard-practice setting for this deployment shape.
app.set('trust proxy', 1)
app.disable('x-powered-by')

// An API that only ever returns JSON: nothing here should be framed, sniffed
// into another type, cached by a shared proxy, or allowed to load anything.
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
    'Cache-Control': 'no-store',
  })
  next()
})

const rawAllowedOrigins = [
  ...(process.env.NODE_ENV === 'production' ? [] : ['http://localhost:5173', 'http://localhost:5174']),
  process.env.FRONTEND_URL,
].filter(Boolean)

/**
 * Normalises origins before comparison — env vars are hand-typed and a
 * trailing slash or stray whitespace is invisible in a dashboard but
 * breaks exact-string matching.
 */
function normalizeOrigin(origin) {
  if (!origin) return ''
  return origin.trim().replace(/\/+$/, '').toLowerCase()
}

const normalizedAllowedOrigins = rawAllowedOrigins.map(normalizeOrigin)

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin) return callback(null, true)
      const normalized = normalizeOrigin(origin)
      const isAllowed = normalizedAllowedOrigins.includes(normalized)
      if (!isAllowed) {
        console.log(
          `CORS rejected — incoming origin: "${origin}" | normalized: "${normalized}" | configured: [${rawAllowedOrigins.join(', ')}]`
        )
      }
      callback(null, isAllowed)
    },
  })
)
// The webhook route needs the exact bytes Paystack signed, not a
// re-serialised copy — express.json() below would parse-then-restring
// them, which can hash differently (key order, whitespace). Scoping a
// raw parser to just this one path, registered before the global json
// parser, is what lets routes/billing.js verify the signature correctly
// while every other route still gets a normal parsed req.body.
app.use('/api/billing/webhook', express.raw({ type: 'application/json', limit: '1mb' }))
app.use(express.json({ limit: '5mb' }))

// Liveness always reports 'ok' (the process is up), but `config` surfaces
// missing env vars proactively — without this, a deployment missing
// SUPABASE_URL or an AI provider key still passes health checks and looks
// "up" while every real endpoint 500s on first use.
app.get('/health', deepHealthLimiter, async (req, res) => {
  const supabaseConfigured = !!(
    (process.env.SUPABASE_URL || process.env.SUPABASE_PROJECT_ID) && process.env.SUPABASE_ANON_KEY
  )
  let aiProviderConfigured = false
  let aiProviderName = null
  try {
    const provider = getProvider()
    aiProviderName = provider.name
    aiProviderConfigured = !!process.env[provider.requiredEnvVar]
  } catch {
    // AI_PROVIDER set to an unrecognised value — surfaced via aiProviderName: null below.
  }

  // ?deep=1 adds one real AI round trip (cached 10 min — see
  // probeProvider), the only way to tell a working key from one that is
  // set but revoked, out of credit, or pointed at a retired model.
  const aiProbe = req.query.deep === '1' ? await probeProvider() : undefined

  res.json({
    status: 'ok',
    service: 'nexus-backend',
    ...(aiProbe ? { aiProbe } : {}),
    timestamp: new Date().toISOString(),
    config: {
      supabase: supabaseConfigured,
      // The service-role key backs both team membership (routes/team.js)
      // AND billing (entitlementService.js/routes/billing.js) — reported
      // here for the same reason as every other key below: this exact
      // gap is what shipped without it. "supabaseServiceKey: false" on a
      // live deploy is the whole diagnosis for the "must be set to manage
      // team membership" error surfacing under Billing.
      supabaseServiceKey: !!process.env.SUPABASE_SERVICE_KEY,
      aiProvider: aiProviderName,
      aiProviderKey: aiProviderConfigured,
      // Same reason the keys above are reported: without this a deploy
      // missing RESEND_API_KEY looks healthy until someone tries to send
      // an invoice and gets a 503.
      email: isEmailConfigured(),
      // Checkout/webhook/verify all throw immediately without this — see
      // lib/paystack.js#getSecretKey.
      paystack: !!process.env.PAYSTACK_SECRET_KEY,
    },
  })
})

app.use('/api', generalLimiter)
app.use('/api', statementsRouter)
app.use('/api', categoriseRouter)
app.use('/api', assistantRouter)
app.use('/api', teamRouter)
app.use('/api', invoicesRouter)
app.use('/api', billingRouter)
app.use('/api', fxRouter)

app.use((req, res) => {
  res.status(404).json({ error: `No route for ${req.method} ${req.path}` })
})

// Trailing 4-arg handler — catches anything that bypasses a route's own
// try/catch (malformed JSON bodies from express.json(), multer errors like
// LIMIT_FILE_SIZE, etc). Without this, those fall through to Express's
// default handler, which returns an HTML page instead of this API's
// { error } JSON contract and can include a stack trace. Never sends the
// stack to the client — only logs it server-side — regardless of NODE_ENV.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error('Unhandled error:', err)
  if (err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Malformed JSON in request body.' })
  }
  if (err.code === 'LIMIT_FILE_SIZE') {
    return res.status(400).json({ error: 'File too large.' })
  }
  res.status(err.status || 500).json({ error: 'Internal server error.' })
})

app.listen(PORT, () => {
  console.log(`PRIXUM backend listening on http://localhost:${PORT}`)
  console.log(`Allowed CORS origins (raw): ${rawAllowedOrigins.join(', ') || '(none configured)'}`)
  // Published exchange rates: on start, then every six hours while awake. The
  // app also asks when its rates look old, which covers a sleeping instance.
  const refresh = () => refreshRatesIfDue({ force: true }).catch((err) => console.error('[fx] refresh failed:', err.message))
  refresh()
  setInterval(refresh, 6 * 60 * 60 * 1000).unref()
})
