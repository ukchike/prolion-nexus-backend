const assert = require('assert')
const { parseCbn, parseFrankfurter, screenRates, sinceDate } = require('../src/lib/fxRates')
const check = (name, fn) => { try { fn(); console.log(`  PASS - ${name}`) } catch (e) { console.log(`  FAIL - ${name}: ${e.message}`); process.exitCode = 1 } }
console.log('\n--- published exchange rates ---')
check('reads the CBN feed: central rate, both spellings, in range only', () => {
  const rows = parseCbn([
    { currency: 'US DOLLAR', ratedate: '2026-05-21', buyingrate: '1371.3079', centralrate: '1371.8079', sellingrate: '1372.3079' },
    { currency: 'POUNDS STERLING ', ratedate: '2026-05-21', centralrate: '1839.5944' },
    { currency: 'US DOLLAR', ratedate: '2001-12-10', centralrate: '112.45' },
    { currency: 'WAUA', ratedate: '2026-05-21', centralrate: '1900' },
    { currency: 'EURO', ratedate: '2026-05-21', centralrate: '0' },
    { currency: 'EURO', ratedate: 'n/a', centralrate: '1590' },
  ], '2020-01-01')
  assert.deepEqual(rows.map((r) => [r.base_currency, r.rate_date, r.rate, r.source]), [
    ['USD', '2026-05-21', 1371.8079, 'cbn'], ['GBP', '2026-05-21', 1839.5944, 'cbn']])
})
check('a changed feed fails loudly instead of storing nonsense', () => assert.throws(() => parseCbn({ error: 'x' }, '2020-01-01')))
check('Frankfurter: naira quotes only, never the identity row', () => {
  const rows = parseFrankfurter([{ date: '2026-05-21', base: 'GHS', quote: 'NGN', rate: 95.2 }, { date: '2026-05-21', base: 'USD', quote: 'USD', rate: 1 }], 'reference')
  assert.equal(rows.length, 1); assert.equal(rows[0].source, 'reference')
})
check('drops figures mistyped at source but never a real devaluation', () => {
  const rows = []
  for (let i = 1; i <= 20; i += 1) {
    const d = `2026-03-${String(i).padStart(2, '0')}`
    const usd = i < 11 ? 470 : 760 // a 60% devaluation overnight
    rows.push({ base_currency: 'USD', rate_date: d, rate: usd }, { base_currency: 'ZAR', rate_date: d, rate: i === 8 ? 2016.8 : usd / 18 }, { base_currency: 'XOF', rate_date: d, rate: i === 15 ? 1958 : usd / 600 })
  }
  const { good, dropped } = screenRates(rows)
  assert.equal(dropped, 2); assert.equal(good.filter((r) => r.base_currency === 'USD').length, 20)
  assert.ok(!good.some((r) => r.rate > 1900))
})
check('drops a lone dollar spike', () => {
  const rows = [1380, 1381, 13.81, 1382, 1383].map((rate, i) => ({ base_currency: 'USD', rate_date: `2026-12-0${i + 1}`, rate }))
  assert.equal(screenRates(rows).dropped, 1)
})
check('first run takes the history, later runs overlap six weeks', () => {
  assert.equal(sinceDate(null), '2020-01-01'); assert.equal(sinceDate('2026-12-31'), '2026-11-19')
})
