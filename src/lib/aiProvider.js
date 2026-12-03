/**
 * Picks which AI provider to use, based on the AI_PROVIDER env var.
 * Defaults to 'anthropic'. Set AI_PROVIDER=groq to use the free Groq
 * option. Switching is an env var change, not a code change.
 */

const { callClaude } = require('./anthropicClient')
const { callGroq } = require('./groqClient')

const PROVIDERS = {
  anthropic: { call: callClaude, requiredEnvVar: 'ANTHROPIC_API_KEY' },
  groq: { call: callGroq, requiredEnvVar: 'GROQ_API_KEY' },
}

function getProviderName() {
  return (process.env.AI_PROVIDER || 'anthropic').toLowerCase()
}

function getProvider() {
  const name = getProviderName()
  const provider = PROVIDERS[name]
  if (!provider) {
    throw new Error(`Unknown AI_PROVIDER "${name}". Valid options: ${Object.keys(PROVIDERS).join(', ')}`)
  }
  return { name, ...provider }
}

/**
 * One tiny real request to the configured provider, to prove the key,
 * account credit and model all actually work — a set-but-revoked key, an
 * exhausted balance or a retired model all look identical to a working
 * setup from the env vars alone. Cached for PROBE_TTL_MS so hitting
 * /health?deep=1 repeatedly can't be used to run up the AI bill; the
 * cache is per process, which is fine for a single Render instance.
 */
const PROBE_TTL_MS = 10 * 60 * 1000
let lastProbe = null

async function probeProvider() {
  if (lastProbe && Date.now() - lastProbe.at < PROBE_TTL_MS) {
    return { ...lastProbe.result, cached: true }
  }
  let result
  const started = Date.now()
  try {
    const provider = getProvider()
    const text = await provider.call('Reply with the single word OK.')
    result = { ok: true, provider: provider.name, ms: Date.now() - started, sample: String(text).trim().slice(0, 20) }
  } catch (err) {
    // The provider's own error text is what makes this useful (e.g. "model
    // not found", "credit balance is too low", "invalid x-api-key"). It is
    // the upstream error message, never the key itself.
    result = { ok: false, provider: getProviderName(), ms: Date.now() - started, error: String(err.message || err).slice(0, 300) }
  }
  lastProbe = { at: Date.now(), result }
  return { ...result, cached: false }
}

module.exports = { getProvider, getProviderName, probeProvider, PROVIDERS }
