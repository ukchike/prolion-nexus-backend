/** CSV and Excel bank statements (src/parsers/statementTable.js). */
const assert = require('node:assert')
const ExcelJS = require('exceljs')
const XLSX = require('@e965/xlsx')
const { parseCSVBuffer, parseExcelBuffer, contentKind } = require('../src/parsers/csvExcelParser')

const tests = []
const test = (name, fn) => tests.push([name, fn])
const csv = (...lines) => parseCSVBuffer(Buffer.from(lines.join('\n')))
const brief = (r) => r.transactions.map((t) => [t.transaction_date, t.debit, t.credit, t.balance])
const xlsx = async (...sheets) => {
  const wb = new ExcelJS.Workbook()
  sheets.forEach((rows, i) => wb.addWorksheet(`S${i + 1}`).addRows(rows))
  return Buffer.from(await wb.xlsx.writeBuffer())
}

test('a "Description" heading does not swallow the credits', () => {
  for (const h of ['Date,Description,Debit,Credit,Balance', 'Date,Description,Withdrawal,Deposit,Balance', 'TXN DATE,NARRATION,DEBIT (NGN),CREDIT (₦),RUNNING BALANCE', 'Date,Particulars,Dr,Cr,Bal. Balance']) {
    assert.deepStrictEqual(brief(csv(h, '01/12/2026,Sale,,50000,150000', '02/12/2026,Rent,"20,000.00",,130000')),
      [['2026-12-01', null, 50000, 150000], ['2026-12-02', 20000, null, 130000]], h)
  }
})
test('account details above the headings, totals and balance rows', () => {
  const r = csv('Account Name,KOLA FOODS LTD', 'Account No,0123456789', 'Total Debit,5', '', 'Trans Date,Value Date,Reference,Narration,Debit,Credit,Balance',
    ',,,Opening Balance,,,100.00', '01-Dec-2026,02-Dec-2026,S123,Sale,0.00,"₦1,000.00","1,100.00"', '02-Dec-2026,02-Dec-2026,S124,Fee,10.75,0.00,"1,089.25"', ',,,Total,10.75,"1,000.00",', 'Closing Balance,,,,,,1089.25')
  assert.deepStrictEqual(brief(r), [['2026-12-01', null, 1000, 1100], ['2026-12-02', 10.75, null, 1089.25]])
  assert.deepStrictEqual(r.unparsedLines, [])
})
test('one Amount column: DR/CR beside it, in it, a minus sign, or the balance', () => {
  const want = [['2026-12-01', null, 500, 1500], ['2026-12-02', 200, null, 1300]]
  assert.deepStrictEqual(brief(csv('Date,Narration,Amount,Type,Balance', '01/12/2026,A,500,CR,1500', '02/12/2026,B,200,DR,1300')), want)
  assert.deepStrictEqual(brief(csv('Date,Narration,Amount,Balance', '01/12/2026,A,500.00 CR,1500 CR', '02/12/2026,B,200.00DR,1300')), want)
  assert.deepStrictEqual(brief(csv('Date,Narration,Amount,Balance', '01/12/2026,A,500,1500', '02/12/2026,B,(200),1300')), want)
  assert.deepStrictEqual(brief(csv('Date,Narration,Amount,Balance', ',Opening balance,,1000', '01/12/2026,A,500,1500', '02/12/2026,B,200,1300')), want)
  // Newest first, and two equal amounts in a row.
  assert.deepStrictEqual(brief(csv('Date,Narration,Amount,Balance', '03/12/2026,C,500,1500', '02/12/2026,B,500,1000', '01/12/2026,A,300,500', '01/12/2026,O,1,800')).map((t) => t.slice(1, 3)), [[null, 500], [null, 500], [300, null]])
  const r = csv('Date,Narration,Amount', '01/12/2026,A,500')
  assert.strictEqual(r.transactions.length, 0)
  assert.match(r.unparsedLines[0].reason, /money in or money out/)
})
test('dates: day first, month first only when proved, and impossible ones listed', () => {
  const d = (...x) => csv('Date,Narration,Debit,Credit', ...x.map((v) => `"${v}",X,1,`))
  const got = (r) => r.transactions.map((t) => t.transaction_date)
  assert.deepStrictEqual(got(d('03/04/2026', '3-Apr-26', '3 April 2026', 'April 3, 2026', '2026-04-03', '2026-04-03T10:15:00', '03/04/2026 14:33', '20260403', '46115')), Array(9).fill('2026-04-03'))
  const us = d('12/25/2026', '01/02/2026')
  assert.deepStrictEqual(got(us), ['2026-12-25', '2026-01-02'])
  assert.match(us.notes[0], /month first/)
  const bad = d('31/02/2026', '25/12/2026', 'soon')
  assert.deepStrictEqual(got(bad), ['2026-12-25'])
  assert.deepStrictEqual(bad.unparsedLines.map((l) => l.row), [2, 4])
})
test('nothing is dropped quietly', () => {
  const r = csv('Date,Description,Debit,Credit', '01/12/2026,A,abc,', '02/12/2026,B,,', '03/12/2026,C,5,6', ',D,7,', '05/12/2026,,8,')
  assert.deepStrictEqual(r.unparsedLines.map((l) => l.row), [2, 3, 4, 5])
  assert.deepStrictEqual(r.transactions.map((t) => [t.description, t.debit]), [['No description', 8]])
})
test('minus signs in a debit column; a reversal among them', () => {
  assert.deepStrictEqual(brief(csv('Date,Description,Money In,Money Out', '01/12/2026,A,,-5', '02/12/2026,B,,-6')).map((t) => t[1]), [5, 6])
  assert.deepStrictEqual(brief(csv('Date,Description,Debit,Credit', '01/12/2026,A,5,', '02/12/2026,Reversal,-5,')).map((t) => t.slice(1, 3)), [[5, null], [null, 5]])
})
test('semicolons, tabs, Windows and UTF-16 text, Category column, example lines', () => {
  const body = (s) => ['Date', 'Description', 'Debit', 'Credit', 'Balance', 'Category'].join(s) + '\r\n' + ['01/12/2026', 'Café', '', '5', '5', 'Sales'].join(s) + '\r\n' + ['02/12/2026', 'EXAMPLE - delete this row', '9', '', '', ''].join(s)
  for (const b of [Buffer.from(body(';')), Buffer.from(body('\t'), 'latin1'), Buffer.from('\ufeff' + body('\t'), 'utf16le'), Buffer.from('\ufeff' + body(','))]) {
    assert.deepStrictEqual(parseCSVBuffer(b).transactions, [{ transaction_date: '2026-12-01', description: 'Café', debit: null, credit: 5, balance: 5, category: 'Sales' }])
  }
})
test('no headings says what is needed', () => {
  assert.match(csv('a,b', '1,2').problem, /Date, Description/)
})
test('xlsx: real dates, formulas, rich text, second sheet named', async () => {
  const head = ['Date', 'Description', 'Debit', 'Credit', 'Balance']
  const r = await parseExcelBuffer(await xlsx(
    [['Kola Foods'], [], head, [new Date('2026-12-01'), { richText: [{ text: 'Sa' }, { text: 'le' }] }, null, { formula: 'A1', result: 50000 }, 150000]],
    [head, [new Date('2026-11-01'), 'Old', 1, null, 1]]))
  assert.deepStrictEqual(r.transactions, [{ transaction_date: '2026-12-01', description: 'Sale', debit: null, credit: 50000, balance: 150000 }])
  assert.match(r.notes[0], /"S2" also holds/)
})
test('xlsx: day and month switched by a US-format Excel are switched back', async () => {
  const r = await parseExcelBuffer(await xlsx([['Date', 'Description', 'Debit', 'Credit'], [new Date('2026-01-12'), 'A', 1, null], [new Date('2026-05-12'), 'B', 1, null], ['25/12/2026', 'C', 1, null]]))
  assert.deepStrictEqual(r.transactions.map((t) => t.transaction_date), ['2026-12-01', '2026-12-05', '2026-12-25'])
  assert.match(r.notes[0], /switched back/)
})
test('old .xls, a web page named .xls, and text named .xls', async () => {
  const rows = [['Date', 'Description', 'Debit', 'Credit', 'Balance'], [new Date(Date.UTC(2026, 11, 1)), 'Sale', null, 50000.5, 150000]]
  const ws = XLSX.utils.aoa_to_sheet(rows, { cellDates: true, UTC: true })
  const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, 'S')
  const old = XLSX.write(wb, { type: 'buffer', bookType: 'biff8' })
  assert.strictEqual(contentKind(old), 'xls')
  const html = Buffer.from('<html><table><tr><td>Date</td><td>Description</td><td>Debit</td><td>Credit</td><td>Balance</td></tr><tr><td>01/12/2026</td><td>Sale</td><td></td><td>50,000.50</td><td>150,000.00</td></tr></table></html>')
  const text = Buffer.from('Date\tDescription\tDebit\tCredit\tBalance\n01/12/2026\tSale\t\t50,000.50\t150,000.00')
  for (const b of [old, html, text]) assert.deepStrictEqual(brief(await parseExcelBuffer(b)), [['2026-12-01', null, 50000.5, 150000]])
  await assert.rejects(parseExcelBuffer(Buffer.from([0x50, 0x4b, 3, 4, 1, 2, 3])), /could not be opened/)
  assert.ok((await parseExcelBuffer(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 1, 2, 3]))).problem)
  assert.strictEqual(contentKind(Buffer.from([1, 0, 2])), null)
})

;(async () => {
  for (const [name, fn] of tests) {
    try { await fn(); console.log(`✓ ${name}`) } catch (e) { console.error(`✗ ${name}\n  ${e.message}`); process.exitCode = 1 }
  }
})()
