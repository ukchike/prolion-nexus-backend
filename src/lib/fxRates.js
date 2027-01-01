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

// A week's overlap picks up a rate published late. Stored rates are kept.
function sinceDate(latest) {
  if (!latest) return HISTORY_START
  return new Date(new Date(latest).getTime() - 7 * 86400000).toISOString().slice(0, 10)
}

async function refreshRates() {
  const db = getAdminClient()
  const [latestCbn, latestRef] = [await latestStored(db, 'cbn'), await latestStored(db, 'reference')]
  const official = await fetchOfficial(sinceDate(latestCbn))
  const rows = [...official.rows, ...await fetchReference(sinceDate(latestRef))]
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

module.exports = { parseCbn, parseFrankfurter, sinceDate, refreshRatesIfDue, CBN_CURRENCIES, REFERENCE_CURRENCIES }
