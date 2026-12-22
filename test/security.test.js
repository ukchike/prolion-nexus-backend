/* Runs the real routers against an in-memory Supabase and a fake session, so
 * a deleted helper or a skipped check fails here rather than in production. */
const assert = require('assert')
const http = require('http')
const crypto = require('crypto')
const express = require('express')

process.env.PAYSTACK_SECRET_KEY = 'sk_test_x'
const sent = []
const DB = {
  company_members: [
    { id: 'm1', company_id: 'A', user_id: 'owner', role: 'owner', status: 'active', permissions: {}, created_at: '1' },
    { id: 'm2', company_id: 'B', user_id: 'owner', role: 'owner', status: 'active', permissions: {}, created_at: '2' },
    { id: 'm3', company_id: 'A', user_id: 'viewer', role: 'staff', status: 'active', permissions: { 'sales.invoices': 'view' }, created_at: '3' },
  ],
  profiles: [{ id: 'owner', active_company_id: 'B' }],
  invoices: [{ id: 'i1', company_id: 'A', invoice_number: 'INV-1', status: 'sent' }],
  company_profiles: [{ id: 'A', legal_name: 'Acme' }],
  billing_transactions: [
    { id: 't1', provider: 'paystack', reference: 'good', owner_user_id: 'owner', amount: 8062.5, currency: 'NGN', status: 'pending', plan_key: 'growth', billing_cycle: 'monthly' },
    { id: 't2', provider: 'paystack', reference: 'short', owner_user_id: 'owner', amount: 8062.5, currency: 'NGN', status: 'pending', plan_key: 'growth', billing_cycle: 'monthly' },
  ],
  billing_events: [], plan_subscriptions: [], ai_usage_log: [],
}
let failUpsert = false
function from(table) {
  const rows = (DB[table] = DB[table] || [])
  const f = []; let op = 'select'; let payload
  const run = () => {
    const hit = rows.filter((r) => f.every((x) => x(r)))
    if (op === 'insert') {
      if (table === 'billing_events' && rows.some((r) => r.event_id === payload.event_id)) return { data: null, error: { code: '23505' } }
      rows.push({ ...payload }); return { data: payload, error: null }
    }
    if (op === 'upsert') { if (failUpsert) return { data: null, error: new Error('db down') }; rows.push({ ...payload }); return { data: payload, error: null } }
    if (op === 'update') { hit.forEach((r) => Object.assign(r, payload)); return { data: hit, error: null } }
    if (op === 'delete') { DB[table] = rows.filter((r) => !hit.includes(r)); return { data: null, error: null } }
    return { data: hit.map((r) => ({ ...r })), error: null, count: hit.length }
  }
  const api = {
    select: () => api, order: () => api, limit: () => api,
    eq: (k, v) => { f.push((r) => r[k] === v); return api },
    in: (k, v) => { f.push((r) => v.includes(r[k])); return api },
    insert: (p) => { op = 'insert'; payload = p; return api },
    upsert: (p) => { op = 'upsert'; payload = p; return api },
    update: (p) => { op = 'update'; payload = p; return api },
    delete: () => { op = 'delete'; return api },
    maybeSingle: async () => { const r = run(); return { ...r, data: Array.isArray(r.data) ? (r.data[0] || null) : r.data } },
    then: (ok, no) => Promise.resolve(run()).then(ok, no),
  }
  return api
}
const admin = {
  from, rpc: async () => ({ data: null, error: null }),
  auth: { admin: { createUser: async ({ email }) => (email === 'has@account.ng' ? { data: null, error: { message: 'already registered' } } : { data: { user: { id: `u-${email}` } }, error: null }), listUsers: async () => ({ data: { users: [{ id: 'existing', email: 'has@account.ng' }] }, error: null }) } },
}
const stub = (path, exports) => { const id = require.resolve(path); require.cache[id] = { id, filename: id, loaded: true, exports } }
stub('../src/lib/supabaseAdmin', { getAdminClient: () => admin })
const realAuth = require('../src/middleware/requireAuth')
stub('../src/middleware/requireAuth', { ...realAuth, requireAuth: (req, res, next) => { req.user = { id: req.headers['x-user'], email: 'x@y.z' }; next() } })
const email = require('../src/lib/emailProvider')
stub('../src/lib/emailProvider', { ...email, sendEmail: async (m) => { sent.push(m); return { id: 'e' } }, isEmailConfigured: () => true })

const app = express()
app.use('/api/billing/webhook', express.raw({ type: 'application/json' }))
app.use(express.json({ limit: '5mb' }))
for (const r of ['team', 'invoices', 'billing', 'statements', 'categorise', 'assistant']) app.use('/api', require(`../src/routes/${r}`))

const PDF = Buffer.from('%PDF-1.4 test').toString('base64')
let base
async function call(method, path, user, body, headers = {}) {
  const raw = typeof body === 'string'
  const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', 'x-user': user, ...headers }, body: body ? (raw ? body : JSON.stringify(body)) : undefined })
  return { status: res.status, body: await res.json().catch(() => null) }
}
const hook = (evt) => { const b = JSON.stringify(evt); return call('POST', '/api/billing/webhook', '', b, { 'x-paystack-signature': crypto.createHmac('sha512', 'sk_test_x').update(b).digest('hex') }) }
const check = async (name, fn) => { try { await fn(); console.log(`  PASS - ${name}`) } catch (e) { console.log(`  FAIL - ${name}: ${e.message}`); process.exitCode = 1 } }

const server = http.createServer(app).listen(0, async () => {
  base = `http://127.0.0.1:${server.address().port}`
  console.log('\n--- security ---')
  await check('an owner can list and invite, in the company they are working in', async () => {
    const list = await call('GET', '/api/team', 'owner'); assert.equal(list.status, 200)
    const r = await call('POST', '/api/team/invite', 'owner', { email: 'New@x.ng', name: 'New', permissions: { 'sales.invoices': 'edit', bogus: 'edit' } })
    assert.equal(r.status, 201)
    const row = DB.company_members.at(-1)
    assert.equal(row.company_id, 'B'); assert.deepEqual(row.permissions, { 'sales.invoices': 'edit' }); assert.equal(row.role, 'staff')
  })
  await check('an invited person is pending, with no access, until they accept', async () => {
    const r = await call('POST', '/api/team/invite', 'owner', { email: 'has@account.ng', name: 'Has Account', permissions: { 'sales.invoices': 'edit' } })
    assert.equal(r.status, 201); assert.equal(r.body.password, null); assert.equal(r.body.existingAccount, true); assert.equal(r.body.emailed, true)
    assert.equal(sent.at(-1).to, 'has@account.ng'); sent.length = 0
    for (const m of DB.company_members.slice(-2)) assert.equal(m.status, 'invited')
    assert.equal((await call('POST', '/api/team/invite', 'existing', { email: 'z@z.ng', name: 'Z' })).status, 404)
  })
  await check('a teammate cannot invite', async () => assert.equal((await call('POST', '/api/team/invite', 'viewer', { email: 'a@b.ng', name: 'A' })).status, 403))
  const mail = { to: 'c@d.ng', subject: 'Invoice', message: 'Hi', pdfBase64: PDF, fileName: '../../evil\r\n.exe' }
  await check('sending needs edit on invoices, and membership of that company', async () => {
    assert.equal((await call('POST', '/api/invoices/i1/send', 'viewer', mail)).status, 403)
    assert.equal((await call('POST', '/api/invoices/i1/send', 'stranger', mail)).status, 404)
    assert.equal(sent.length, 0)
  })
  await check('only a real PDF leaves by email, under a safe name', async () => {
    assert.equal((await call('POST', '/api/invoices/i1/send', 'owner', { ...mail, pdfBase64: Buffer.from('MZ evil').toString('base64') })).status, 400)
    assert.equal((await call('POST', '/api/invoices/i1/send', 'owner', mail)).status, 200)
    assert.match(sent[0].attachments[0].filename, /^[\w .()-]+\.pdf$/)
  })
  await check('plan limits cannot be skipped by leaving the company out', async () => {
    process.env.ANTHROPIC_API_KEY = 'x'
    assert.equal((await call('POST', '/api/categorise-transactions', 'owner', { transactions: [{ id: '1', description: 'x' }] })).status, 400)
    assert.equal((await call('POST', '/api/assistant/query', 'owner', { question: 'hi' })).status, 400)
  })
  await check('a forged webhook is refused', async () => assert.equal((await call('POST', '/api/billing/webhook', '', '{}', { 'x-paystack-signature': 'no' })).status, 401))
  await check('an underpayment does not activate a plan', async () => {
    await hook({ event: 'charge.success', data: { id: 1, reference: 'short', amount: 100, currency: 'NGN' } })
    assert.equal(DB.plan_subscriptions.length, 0); assert.equal(DB.billing_transactions[1].status, 'failed')
  })
  await check('a payment that fails half-way is retried, then applied once', async () => {
    const evt = { event: 'charge.success', data: { id: 2, reference: 'good', amount: 806250, currency: 'NGN' } }
    failUpsert = true; assert.equal((await hook(evt)).status, 500); assert.equal(DB.billing_transactions[0].status, 'pending')
    failUpsert = false; assert.equal((await hook(evt)).status, 200); assert.equal(DB.billing_transactions[0].status, 'success')
    assert.equal((await hook(evt)).body.duplicate, true); assert.equal(DB.plan_subscriptions.length, 1)
  })
  await check('two-factor accounts need an aal2 session', async () => {
    const tok = (aal) => `h.${Buffer.from(JSON.stringify({ aal })).toString('base64url')}.s`
    const u = { factors: [{ status: 'verified' }] }
    assert.equal(realAuth.needsSecondFactor(u, tok('aal1')), true); assert.equal(realAuth.needsSecondFactor(u, tok('aal2')), false)
    assert.equal(realAuth.needsSecondFactor({ factors: [] }, tok('aal1')), false)
  })
  server.close(); console.log(process.exitCode ? 'SECURITY CHECKS FAILED' : 'ALL SECURITY CHECKS PASSED')
})
