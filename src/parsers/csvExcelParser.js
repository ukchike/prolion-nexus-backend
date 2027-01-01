/**
 * Opens a CSV or Excel bank statement and hands its rows to
 * statementTable.js, which reads them.
 *
 * What a file is called says little about what it is: several banks'
 * ".xls" downloads are really a web page or tab-separated text, so Excel
 * files are opened by their contents.
 */

const Papa = require('papaparse')
const ExcelJS = require('exceljs')
const { readStatementRows, findHeadings } = require('./statementTable')

const NO_HEADINGS = 'The column headings were not found. The file needs Date, Description, and Debit and Credit (or Amount) columns. You can copy the lines into the PRIXUM template and upload that.'

class StatementFileError extends Error {}

const ZIP = [0x50, 0x4b, 0x03, 0x04]
const OLE = [0xd0, 0xcf, 0x11, 0xe0]
const startsWith = (buffer, bytes) => bytes.every((b, i) => buffer[i] === b)

/** Text in whichever encoding Excel or the bank saved it, or null if binary. */
function decodeText(buffer) {
  if (buffer[0] === 0xff && buffer[1] === 0xfe) return new TextDecoder('utf-16le').decode(buffer)
  if (buffer[0] === 0xfe && buffer[1] === 0xff) return new TextDecoder('utf-16be').decode(buffer)
  if (buffer.includes(0x00) || buffer.subarray(0, 5).toString('latin1') === '%PDF-') return null
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch {
    // "CSV (Comma delimited)" from Excel on Windows is not UTF-8.
    return new TextDecoder('windows-1252').decode(buffer)
  }
}

/** 'xlsx' | 'xls' | 'html' | 'text' | null, from the contents alone. */
function contentKind(buffer) {
  if (!buffer?.length) return null
  if (startsWith(buffer, ZIP)) return 'xlsx'
  if (startsWith(buffer, OLE)) return 'xls'
  const text = decodeText(buffer)
  if (text === null) return null
  return /^\s*<(!doctype|html|table|\?xml|head|body|style|meta)/i.test(text) ? 'html' : 'text'
}

function read(rows) {
  const result = readStatementRows(rows)
  if (result) return result
  return { transactions: [], unparsedLines: [], notes: [], problem: NO_HEADINGS }
}

/** The first sheet with a statement on it; any others are named, not merged. */
function readSheets(sheets) {
  const usable = sheets.filter((s) => findHeadings(s.rows))
  if (!usable.length) return read([])
  const result = read(usable[0].rows)
  if (usable.length > 1) {
    result.notes.push(`Only the sheet "${usable[0].name}" was read. ${usable.slice(1).map((s) => `"${s.name}"`).join(', ')} also ${usable.length > 2 ? 'hold' : 'holds'} transactions: save each as its own file to import it.`)
  }
  return result
}

function parseText(text) {
  // Account details above the headings defeat automatic detection of the
  // separator, so each is tried and the one that finds most headings wins.
  let best = null
  for (const delimiter of [',', ';', '\t', '|']) {
    const rows = Papa.parse(text.replace(/^\uFEFF/, ''), { delimiter, skipEmptyLines: false }).data
    const columns = Object.keys(findHeadings(rows)?.map || {}).length
    if (columns && (!best || columns > best.columns)) best = { rows, columns }
  }
  return read(best ? best.rows : [])
}

function parseCSVBuffer(buffer) {
  const text = decodeText(buffer)
  return text === null ? read([]) : parseText(text)
}

/** An ExcelJS cell as a string, number, Date or null. */
function cellValue(v) {
  if (v === null || v === undefined || v instanceof Date || typeof v === 'number' || typeof v === 'string') return v ?? null
  if (typeof v === 'object') {
    if (v.richText) return v.richText.map((t) => t.text).join('')
    if ('result' in v) return cellValue(v.result)
    if ('formula' in v || 'sharedFormula' in v) return '#formula'
    if (v.text !== undefined) return cellValue(v.text)
    if (v.error) return String(v.error)
    return null
  }
  return String(v)
}

async function readXlsx(buffer) {
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(buffer)
  return workbook.worksheets.map((ws) => {
    const rows = []
    ws.eachRow({ includeEmpty: false }, (row, number) => {
      // Kept at its own row number, so a line that cannot be read is reported
      // by the number the user sees in Excel.
      rows[number - 1] = Array.from(row.values.slice(1), cellValue)
    })
    return { name: ws.name, rows: Array.from(rows, (r) => r || []) }
  })
}

/** Excel 97-2003 files, and web pages saved as .xls. */
function readOldExcel(buffer, kind) {
  const XLSX = require('@e965/xlsx')
  const options = { raw: true, cellFormula: false, cellHTML: false, dense: true }
  const wb = kind === 'html'
    ? XLSX.read(decodeText(buffer), { ...options, type: 'string' })
    : XLSX.read(buffer, { ...options, type: 'buffer', cellDates: true, UTC: true })
  return wb.SheetNames.map((name) => ({
    name,
    rows: XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, raw: true, defval: null, blankrows: true, UTC: true }),
  }))
}

async function parseExcelBuffer(buffer) {
  const kind = contentKind(buffer)
  if (kind === 'text') return parseCSVBuffer(buffer)
  let sheets
  try {
    sheets = kind === 'xlsx' ? await readXlsx(buffer) : readOldExcel(buffer, kind)
  } catch (err) {
    throw new StatementFileError(/password|encrypt/i.test(err.message)
      ? 'This Excel file is locked with a password. Open it, remove the password, save it, then upload it again.'
      : 'This Excel file could not be opened. Open it in Excel, save it as .xlsx or .csv, then upload that.')
  }
  return readSheets(sheets)
}

module.exports = { parseCSVBuffer, parseExcelBuffer, contentKind, StatementFileError }
