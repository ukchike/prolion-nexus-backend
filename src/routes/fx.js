/** Brings the published exchange rates up to date. The rates themselves are
 * read by the app straight from public_fx_rates. */
const express = require('express')
const { requireAuth } = require('../middleware/requireAuth')
const { refreshRatesIfDue } = require('../lib/fxRates')

const router = express.Router()

router.post('/fx/refresh', requireAuth, async (req, res) => {
  try {
    const result = await refreshRatesIfDue()
    return res.json({ latest: result?.latest || null })
  } catch (err) {
    console.error('FX refresh error:', err.message)
    return res.status(502).json({ error: 'Could not reach the published rates just now. Rates already saved still work.' })
  }
})

module.exports = router
