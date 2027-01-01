/**
 * Turns the rows of a CSV or Excel bank statement into transactions.
 *
 * Banks lay these files out differently: account details above the headings,
 * separate Debit and Credit columns or one Amount with DR/CR beside it, naira
 * signs, totals at the foot. The rule throughout is that no money is dropped
 * quietly: a line that cannot be read is returned in `unparsedLines` with the
 * reason, and anything assumed about the whole file is said in `notes`.
 *
 * A cell is a string, a number, a Date (Excel's own dates) or null.
 */

const HEADER_SEARCH_ROWS = 60

// In order of preference. A heading matches when it equals one of these, or
// failing that contains one as whole words - never as part of another word:
// "cr" inside "desCRiption" used to make the description the credit column.
const HEADINGS = {
  date: ['transaction date', 'trans date', 'txn date', 'tran date', 'posting date', 'posted date', 'post date', 'date', 'date time', 'value date'],
  description: ['description', 'narration', 'particulars', 'transaction details', 'transaction description', 'details', 'remarks', 'remark', 'narrative', 'memo'],
  type: ['dr cr', 'cr dr', 'debit credit', 'credit debit', 'd c', 'c d', 'transaction type', 'trans type', 'type', 'indicator'],
  debit: ['debit', 'debits', 'debit amount', 'withdrawal', 'withdrawals', 'money out', 'paid out', 'amount out', 'payments', 'payment', 'outflow', 'dr'],
  credit: ['credit', 'credits', 'credit amount', 'deposit', 'deposits', 'lodgement', 'lodgements', 'lodgments', 'money in', 'paid in', 'amount in', 'receipts', 'receipt', 'inflow', 'cr'],
  amount: ['amount', 'transaction amount', 'trans amount', 'value'],
  balance: ['balance', 'running balance', 'closing balance', 'available balance', 'book balance', 'ledger balance'],
  category: ['category', 'prixum category', 'account category'],
  party: ['to from', 'from to', 'beneficiary', 'counterparty', 'sender', 'payee'],
}
// Headings that hold a number or a reference, not what their words suggest.
const NOT_A_COLUMN = /\b(count|no|number|ref|reference|id|code|branch)\b/

const words = (v) => String(v ?? '')
  .toLowerCase()
  .replace(/\(.*?\)|₦|\bngn\b|\bnaira\b/g, ' ')
  .replace(/[^a-z0-9]+/g, ' ')
  .trim()

/** Which column holds what, or null when this row is not the headings. */
function mapHeadings(row) {
  const cells = Array.from(row, (c) => (typeof c === 'string' && c.length <= 60 ? words(c) : ''))
  const map = {}
  const taken = new Set()
  const claim = (field, test) => {
    if (map[field] !== undefined) return
    for (const name of HEADINGS[field]) {
      const i = cells.findIndex((c, n) => c && !taken.has(n) && test(c, name))
      if (i !== -1) { map[field] = i; taken.add(i); return }
    }
  }
  const fields = Object.keys(HEADINGS)
  for (const f of fields) claim(f, (c, name) => c === name)
  for (const f of fields) {
    if (f === 'party' || f === 'category') continue
    claim(f, (c, name) => name.length > 2 && !NOT_A_COLUMN.test(c) && (f === 'date' || !/\bdate\b/.test(c)) && ` ${c} `.includes(` ${name} `))
  }
  const money = map.debit !== undefined || map.credit !== undefined || map.amount !== undefined
  return map.date !== undefined && (map.description !== undefined || map.party !== undefined) && money ? map : null
}

function findHeadings(rows) {
  for (let i = 0; i < Math.min(rows.length, HEADER_SEARCH_ROWS); i += 1) {
    const map = mapHeadings(rows[i] || [])
    if (map) return { index: i, map }
  }
  return null
}

const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100

/** { value, side } - side is 'DR' or 'CR' when the cell itself says so.
 *  value is null for an empty cell, NaN for one that is not an amount. */
function readAmount(cell) {
  if (cell === null || cell === undefined) return { value: null }
  if (typeof cell === 'number') return { value: round2(cell) }
  let s = String(cell).replace(/[\s\u00a0]+/g, ' ').trim()
  if (!s || /^(-+|–|—|nil|n\/a)$/i.test(s)) return { value: null }
  let side
  s = s.replace(/^(DR|CR)\b\.?\s*|\s*(DR|CR)\.?$/i, (m) => { side = m.replace(/[^a-z]/gi, '').toUpperCase(); return '' })
  let negative = false
  if (/^\(.*\)$/.test(s)) { negative = true; s = s.slice(1, -1) }
  s = s.replace(/₦|NGN|[$£€]|USD|GBP|EUR/gi, '').replace(/^([-+]?)\s*N\s*(?=\d)/i, '$1').replace(/[\s,']/g, '')
  if (/^\d[\d.]*-$/.test(s)) s = `-${s.slice(0, -1)}`
  if (!/^[-+]?(\d+\.?\d*|\.\d+)$/.test(s)) return { value: NaN }
  const n = Number(s)
  return { value: round2(negative ? -Math.abs(n) : n), side }
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const iso = (y, m, d) => {
  const year = y < 100 ? 2000 + y : y
  const t = new Date(Date.UTC(year, m - 1, d))
  // Rejects 31/02 and 2026-25-12, which used to be passed on as they were.
  if (t.getUTCFullYear() !== year || t.getUTCMonth() !== m - 1 || t.getUTCDate() !== d) return null
  return year >= 1990 && year <= 2100 ? t.toISOString().slice(0, 10) : null
}

/** A date cell as { iso } when it can only mean one day, or { a, b, y } when
 *  it is two numbers whose order the rest of the column has to settle. */
function readDate(cell) {
  if (cell instanceof Date) {
    if (Number.isNaN(cell.getTime())) return null
    const t = new Date(cell.getTime() + 500)
    const value = iso(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate())
    return value && { iso: value, native: true }
  }
  // Excel's day number, when the cell lost its date format.
  if (typeof cell === 'number' || /^\d{5}(\.\d+)?$/.test(String(cell ?? '').trim())) {
    const n = Number(cell)
    if (n < 32874 || n > 73415) return null
    return { iso: new Date(Math.round((Math.floor(n) - 25569) * 864e5)).toISOString().slice(0, 10), native: true }
  }
  const s = String(cell ?? '').trim()
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?!\d)/.exec(s) || /^(\d{4})(\d{2})(\d{2})$/.exec(s)
  if (m) return { iso: iso(+m[1], +m[2], +m[3]) }
  m = /^(?:[a-z]{3,9},?\s+)?(\d{1,2})(?:st|nd|rd|th)?[-/.,\s]*([a-z]{3,9})\.?[-/.,\s]*(\d{4}|\d{2})(?!\d)/i.exec(s)
  if (m) return { iso: iso(+m[3], MONTHS.indexOf(m[2].slice(0, 3).toLowerCase()) + 1, +m[1]) }
  m = /^(?:[a-z]{3,9},?\s+)?([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})(?!\d)/i.exec(s)
  if (m) return { iso: iso(+m[3], MONTHS.indexOf(m[1].slice(0, 3).toLowerCase()) + 1, +m[2]) }
  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}|\d{2})(?!\d)/.exec(s)
  if (m) return { a: +m[1], b: +m[2], y: +m[3] }
  return null
}

const SIDE = (v) => {
  const w = words(v)
  if (/^(dr|d|debit|withdrawal|money out|out|outflow|outward)\b/.test(w)) return 'DR'
  if (/^(cr|c|credit|deposit|lodgement|money in|in|inflow|inward)\b/.test(w)) return 'CR'
  return null
}

const SUMMARY = /^(opening|closing|available|cleared|uncleared|ledger|book)\s*(book\s*)?bal|^bal(ance)?\.?\s*(b|c|brought|carried)\s*\/?\s*(f|d|fwd|forward|down)\b|^balance\s*(b\/f|c\/f|b\/d|c\/d|bf|cf)\b|^(grand\s*|sub\s*-?)?totals?\b/i
// The sample lines in PRIXUM's own template.
const EXAMPLE = /^EXAMPLE\b/

const show = (row) => Array.from(row, (c) => (c instanceof Date && !Number.isNaN(c.getTime()) ? c.toISOString().slice(0, 10) : c ?? ''))
  .map((c) => String(c).trim()).filter(Boolean).join(' | ').slice(0, 200)

function readStatementRows(rows) {
  const found = findHeadings(rows)
  if (!found) return null
  const { map, index } = found
  const at = (row, field) => (map[field] === undefined ? null : row[map[field]] ?? null)
  const notes = []
  const unparsedLines = []
  const fail = (line, row, reason) => unparsedLines.push({ line: show(row), row: line, reason })

  const body = []
  let openingBalance = null
  rows.slice(index + 1).forEach((row, i) => {
    if (!row || !show(row)) return
    const line = index + 2 + i
    // Some banks repeat the headings on every printed page.
    if (mapHeadings(row)) return
    const text = [at(row, 'description'), at(row, 'party')].map((v) => String(v ?? '').replace(/\s+/g, ' ').trim()).filter(Boolean)
    const description = text[0] || ''
    if (EXAMPLE.test(description)) return
    const debit = readAmount(at(row, 'debit'))
    const credit = readAmount(at(row, 'credit'))
    const amount = readAmount(at(row, 'amount'))
    const balance = readAmount(at(row, 'balance'))
    const date = readDate(at(row, 'date'))
    const moneyCells = [debit, credit, amount]
    const hasMoney = moneyCells.some((m) => m.value)
    const first = show(row)
    const rawDate = at(row, 'date')
    const noDate = rawDate === null || String(rawDate).trim() === '' || (!date && SUMMARY.test(String(rawDate).trim()))
    if (SUMMARY.test(description) && (!hasMoney || noDate || /^(opening|closing|bal)/i.test(description))) {
      if (!body.length && balance.value) openingBalance = balance.value
      return
    }
    if (noDate && (SUMMARY.test(first) || !hasMoney)) return
    body.push({ row, line, description, debit, credit, amount, balance, date, rawDate })
  })

  // Day first is how Nigerian banks write it. Month first only when the file
  // proves it: a second number above 12 somewhere and no first number above 12.
  const pairs = body.map((r) => r.date).filter((d) => d && d.a !== undefined)
  const dayFirst = pairs.some((d) => d.a > 12)
  const monthFirst = !dayFirst && pairs.some((d) => d.b > 12)
  if (monthFirst) notes.push('Dates in this file are written month first (12/25/2026), so they were read that way.')
  // Opening a day-first CSV in a US-format Excel turns 01/12 into 12 January
  // and leaves 25/12 as text. Text days above 12 beside real dates whose day
  // never passes 12 is that, and nothing else.
  const natives = body.map((r) => r.date).filter((d) => d?.native)
  const swapped = dayFirst && natives.length > 0
    && natives.every((d) => Number(d.iso.slice(8)) <= 12)
    && pairs.every((d) => d.a > 12)
  if (swapped) notes.push('Excel had switched the day and month on some dates in this file. They were switched back; check the first few dates.')
  const dateOf = (d) => {
    if (!d) return null
    if (d.iso) return swapped && d.native ? iso(+d.iso.slice(0, 4), +d.iso.slice(8), +d.iso.slice(5, 7)) : d.iso
    return d.a === undefined ? null : monthFirst ? iso(d.y, d.a, d.b) : iso(d.y, d.b, d.a)
  }

  // A Debit column printed with minus signs throughout is still a debit
  // column. One with the odd minus is showing a reversal.
  const allNegative = (field) => {
    const v = body.map((r) => r[field].value).filter((n) => n)
    return v.length > 0 && v.every((n) => n < 0)
  }
  const debitMinus = allNegative('debit')
  const creditMinus = allNegative('credit')
  const signed = body.some((r) => r.amount.value < 0)

  const balanceOf = (r) => {
    const { value, side } = r.balance
    if (value === null || Number.isNaN(value)) return null
    return side === 'DR' ? -Math.abs(value) : value
  }
  // Last resort for one unsigned Amount column: the balance moved by exactly
  // that amount, up or down, from the line before it. Which neighbour came
  // before depends on whether the file runs oldest or newest first, so that is
  // settled once for the whole file, by which reading explains more lines.
  const movement = (i, step) => {
    const other = body[i + step] ? balanceOf(body[i + step]) : step < 0 ? openingBalance : null
    const bal = balanceOf(body[i])
    const amt = body[i].amount.value
    if (bal === null || other === null || !amt) return null
    if (Math.abs(other + amt - bal) < 0.01) return 'CR'
    if (Math.abs(other - amt - bal) < 0.01) return 'DR'
    return null
  }
  const explained = (step) => body.filter((_, i) => movement(i, step)).length
  let step = null
  const sideFromBalance = (i) => {
    if (step === null) step = explained(-1) >= explained(1) ? -1 : 1
    return movement(i, step)
  }

  const transactions = []
  body.forEach((r, i) => {
    const date = dateOf(r.date)
    if (!date) {
      fail(r.line, r.row, String(r.rawDate ?? '').trim() ? `"${show([r.rawDate])}" is not a date PRIXUM can read` : 'no date')
      return
    }
    if ([r.debit, r.credit, r.amount].some((m) => Number.isNaN(m.value))) { fail(r.line, r.row, 'the amount is not a number'); return }

    let net = null
    const d = r.debit.value ? (debitMinus ? Math.abs(r.debit.value) : r.debit.value) : 0
    const c = r.credit.value ? (creditMinus ? Math.abs(r.credit.value) : r.credit.value) : 0
    if (d && c) { fail(r.line, r.row, 'both a debit and a credit on one line'); return }
    if (d) net = -d
    else if (c) net = c
    else if (r.amount.value) {
      const v = r.amount.value
      const side = r.amount.side || SIDE(at(r.row, 'type')) || (signed ? (v < 0 ? 'DR' : 'CR') : sideFromBalance(i))
      if (!side) { fail(r.line, r.row, 'cannot tell whether this is money in or money out'); return }
      net = side === 'DR' ? -Math.abs(v) : Math.abs(v)
    }
    if (!net) {
      fail(r.line, r.row, 'no amount')
      return
    }
    const t = {
      transaction_date: date,
      description: r.description || String(at(r.row, 'party') ?? '').trim() || 'No description',
      debit: net < 0 ? -net : null,
      credit: net > 0 ? net : null,
      balance: balanceOf(r),
    }
    const category = String(at(r.row, 'category') ?? '').trim()
    if (category) t.category = category
    transactions.push(t)
  })

  return { transactions, unparsedLines, notes }
}

module.exports = { readStatementRows, findHeadings, readAmount, readDate }
