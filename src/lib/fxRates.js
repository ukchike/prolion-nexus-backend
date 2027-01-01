/**
 * Published exchange rates, kept in public_fx_rates (migration 065).
 *
 * The rate is the Central Bank of Nigeria's official central rate: it is the
 * one the Nigeria Tax Act 2025 measures foreign-currency expenses at, and one
 * an auditor can look up independently. Two routes to the same figures:
 *
 *   1. the CBN's own feed, which carries its exact rates since 2001;
 *   2. Frankfurter (frankfurter.dev, open source), which republishes the CBN
 *      series, for when the CBN's site is down or refuses us.
 *
 * Currencies the CBN does not publish (cedi, Kenyan shilling, Canadian dollar)
 * come from Frankfurter's average across central banks and are stored as
 * 'reference', so a report never passes one off as a CBN rate.
 *
 * Rates are only ever added, never changed once stored: a statement translated
 * last month must translate the same way today.
 */
const { getAdminClient } = require('./supabaseAdmin')

const CBN_URL = 'https://www.cbn.gov.ng/api/GetAllExchangeRates'
const FRANKFURTER = 'https://api.frankfurter.dev/v2/rates'
const QUOTE = 'NGN'
const HISTORY_START = '2020-01-01'
const REFERENCE_CURRENCIES = ['GHS', 'KES', 'CAD']

// The CBN spells several currencies more than one way across the years.
const CBN_NAMES = {
  'US DOLLAR': 'USD',
  'POUND STERLING': 'GBP',
  'POUNDS STERLING': 'GBP',
  EURO: 'EUR',
  'SWISS FRANC': 'CHF',
  YEN: 'JPY',
  'JAPANESE YEN': 'JPY',
  'YUAN/RENMINBI': 'CNY',
  RIYAL: 'SAR',
  'SOUTH AFRICAN RAND': 'ZAR',
  'UAE DIRHAM': 'AED',
  'DANISH KRONA': 'DKK',
  'DANISH KRONER': 'DKK',
  CFA: 'XOF',
}
const CBN_CURRENCIES = [...new Set(Object.values(CBN_NAMES))]
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

const row = (base, date, rate, source) => ({ base_currency: base, quote_currency: QUOTE, rate_date: date, rate, source })

/** The CBN feed's rows, keeping only currencies we know and sane figures. */
function parseCbn(data, since) {
  if (!Array.isArray(data)) throw new Error('The CBN feed did not return a list.')
  const byKey = new Map()
  for (const entry of data) {
    const base = CBN_NAMES[String(entry?.currency || '').trim().replace(/\s+/g, ' ').toUpperCase()]
    const date = String(entry?.ratedate || '').slice(0, 10)
    const rate = Number(entry?.centralrate)
    if (!base || !ISO_DATE.test(date) || date < since || !(rate > 0)) continue
    byKey.set(`${base}|${date}`, row(base, date, rate, 'cbn'))
  }
  return [...byKey.values()]
}

// How far a currency's rate against the dollar may sit from its own median over
// the surrounding days. The CFA franc is published with a lag, so it swings.
const TOLERANCE = { XOF: 0.3, ZAR: 0.12 }
const DEFAULT_TOLERANCE = 0.08
const WINDOW_DAYS = 20
const median = (list) => {
  const a = [...list].sort((x, y) => x - y)
  return a.length % 2 ? a[(a.length - 1) / 2] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2
}
const day = (date) => new Date(date).getTime() / 86400000

/**
 * Drops figures mistyped at source: the feed has shown the CFA franc at 1,958
 * naira and the rand at 2,016. Compared through the dollar, so that a genuine
 * devaluation, which moves every currency together, is never mistaken for one.
 * The dollar itself is dropped only as a lone spike its neighbours contradict.
 * A dropped day simply uses the last good rate before it.
 */
function screenRates(rows) {
  const usdRows = rows.filter((r) => r.base_currency === 'USD').sort((a, b) => (a.rate_date < b.rate_date ? -1 : 1))
  const usdBad = new Set()
  usdRows.forEach((r, i) => {
    const [p, n] = [usdRows[i - 1]?.rate, usdRows[i + 1]?.rate]
    if (p && n && Math.abs(p / n - 1) < 0.2 && Math.abs(r.rate / p - 1) > 0.4 && Math.abs(r.rate / n - 1) > 0.4) usdBad.add(r)
  })
  const usd = new Map(usdRows.filter((r) => !usdBad.has(r)).map((r) => [r.rate_date, r.rate]))
  const crosses = new Map()
  for (const r of rows) {
    if (r.base_currency === 'USD' || !usd.has(r.rate_date)) continue
    if (!crosses.has(r.base_currency)) crosses.set(r.base_currency, [])
    crosses.get(r.base_currency).push({ r, at: day(r.rate_date), cross: r.rate / usd.get(r.rate_date) })
  }
  const bad = new Set(usdBad)
  for (const [code, list] of crosses) {
    for (const x of list) {
      const near = list.filter((y) => Math.abs(y.at - x.at) <= WINDOW_DAYS).map((y) => y.cross)
      if (near.length >= 5 && Math.abs(x.cross / median(near) - 1) > (TOLERANCE[code] ?? DEFAULT_TOLERANCE)) bad.add(x.r)
    }
  }
  // Nothing to check it against without a dollar rate for the day.
  const good = rows.filter((r) => !bad.has(r) && (r.base_currency === 'USD' || usd.has(r.rate_date)))
  return { good, dropped: rows.length - good.length }
}

function parseFrankfurter(data, source) {
  if (!Array.isArray(data)) throw new Error('Frankfurter did not return a list.')
  return data
    .filter((r) => r.quote === QUOTE && r.base !== QUOTE && ISO_DATE.test(r.date) && Number(r.rate) > 0)
    .map((r) => row(r.base, r.date, Number(r.rate), source))
}

async function getJson(url) {
  const res = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(60000) })
  if (!res.ok) throw new Error(`${new URL(url).host} answered ${res.status}`)
  return res.json()
}

const frankfurterUrl = (base, since, provider) =>
  `${FRANKFURTER}?base=${base}&quotes=${QUOTE}&from=${since}${provider ? `&providers=${provider}` : ''}`

async function fetchOfficial(since) {
  try {
    const rows = parseCbn(await getJson(CBN_URL), since)
    if (!rows.length) throw new Error('The CBN feed had no rates in range.')
    return { via: 'cbn.gov.ng', rows }
  } catch (err) {
    console.warn('[fx] CBN feed unavailable, using Frankfurter:', err.message)
    const rows = []
    for (const base of CBN_CURRENCIES) {
      try {
        rows.push(...parseFrankfurter(await getJson(frankfurterUrl(base, since, 'CBN')), 'cbn'))
      } catch (e) {
        console.warn(`[fx] ${base} from Frankfurter failed:`, e.message)
      }
    }
    return { via: 'frankfurter.dev', rows }
  }
}

async function fetchReference(since) {
  const rows = []
  for (const base of REFERENCE_CURRENCIES) {
    try {
      rows.push(...parseFrankfurter(await getJson(frankfurterUrl(base, since)), 'reference'))
    } catch (e) {
      console.warn(`[fx] ${base} reference rate failed:`, e.message)
    }
  }
  return rows
}

async function latestStored(db, source) {
  const { data, error } = await db.from('public_fx_rates')
    .select('rate_date').eq('source', source).order('rate_date', { ascending: false }).limit(1)
  if (error) throw error
  return data?.[0]?.rate_date || null
}

// Six weeks' overlap picks up a rate published late, and gives screenRates
// enough days to judge a new figure against. Stored rates are kept.
function sinceDate(latest) {
  if (!latest) return HISTORY_START
  return new Date(new Date(latest).getTime() - 42 * 86400000).toISOString().slice(0, 10)
}

async function refreshRates() {
  const db = getAdminClient()
  const [latestCbn, latestRef] = [await latestStored(db, 'cbn'), await latestStored(db, 'reference')]
  const official = await fetchOfficial(sinceDate(latestCbn))
  const { good, dropped } = screenRates(official.rows)
  if (dropped) console.warn(`[fx] ${dropped} official figures left out as mistyped at source`)
  const rows = [...good, ...await fetchReference(sinceDate(latestRef))]
  for (let i = 0; i < rows.length; i += 1000) {
    const { error } = await db.from('public_fx_rates')
      .upsert(rows.slice(i, i + 1000), { onConflict: 'base_currency,quote_currency,rate_date', ignoreDuplicates: true })
    if (error) throw error
  }
  const latest = await latestStored(db, 'cbn')
  console.log(`[fx] ${rows.length} rates read via ${official.via}; latest official rate ${latest}`)
  return { latest, via: official.via }
}

const MIN_INTERVAL_MS = 60 * 60 * 1000
let running = null
let last = { at: 0, result: null }

/** Refreshes at most once an hour however many people ask. */
function refreshRatesIfDue({ force = false } = {}) {
  if (running) return running
  if (!force && Date.now() - last.at < MIN_INTERVAL_MS) return Promise.resolve(last.result)
  running = refreshRates()
    .then((result) => { last = { at: Date.now(), result }; return result })
    .catch((err) => { last = { at: Date.now(), result: null }; throw err })
    .finally(() => { running = null })
  return running
}

module.exports = { parseCbn, parseFrankfurter, screenRates, sinceDate, refreshRatesIfDue, CBN_CURRENCIES, REFERENCE_CURRENCIES }
