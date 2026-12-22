/**
 * Team membership management for a PRIXUM company — list/invite/remove.
 * Every route resolves the caller's own company_members row first (via
 * the service-role client, since a normal anon-key client can't see
 * across a whole table the way this needs to for the authorization
 * checks below) and enforces owner-only for invite/remove itself, rather
 * than delegating that to RLS. inviteUserByEmail needs the service-role
 * key regardless — it's an Auth Admin API call, not a table operation —
 * so once that client exists there's no separate anon-key path worth
 * maintaining alongside it.
 */
const express = require('express')
const { requireAuth } = require('../middleware/requireAuth')
const { getAdminClient } = require('../lib/supabaseAdmin')
const { generatePassword } = require('../lib/generatedPassword')
const { getOwnMembership } = require('../lib/membership')
const { teamWriteLimiter } = require('../middleware/rateLimiters')
const { sendEmail, isEmailConfigured } = require('../lib/emailProvider')

const router = express.Router()

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/**
 * Finds an auth user by email address.
 *
 * The Admin API has no get-by-email, so this pages the user list. Bounded
 * deliberately: this only runs when createUser has already told us the
 * address is taken, so the account exists and will be found — the cap is
 * there so a very large project cannot turn one invite into an unbounded
 * scan.
 */
async function findUserByEmail(supabaseAdmin, email) {
  const PER_PAGE = 200
  const MAX_PAGES = 25
  for (let page = 1; page <= MAX_PAGES; page++) {
    const { data, error } = await supabaseAdmin.auth.admin.listUsers({ page, perPage: PER_PAGE })
    if (error || !data?.users?.length) return null
    const hit = data.users.find((u) => (u.email || '').toLowerCase() === email)
    if (hit) return hit
    if (data.users.length < PER_PAGE) return null
  }
  return null
}

// What a member can be granted, and at what level. Mirrors
// src/lib/permissions.js in the frontend and the keys the RLS policies in
// 046 read with `permissions->>key`.
//
// Validated here because the request body is client-supplied: this column
// decides access, so an unknown key or a made-up level must never reach it.
// Anything not recognised is dropped rather than rejected — an older client
// sending a key this server has not heard of should still be able to invite
// someone, with the keys it does understand.
const RESOURCE_KEYS = new Set([
  'banking.statements', 'banking.transactions',
  'sales.customers', 'sales.quotes', 'sales.invoices', 'sales.payments',
  'purchases.suppliers', 'purchases.orders', 'purchases.bills', 'purchases.payments',
  'inventory.items', 'inventory.movements',
  'payroll.employees', 'payroll.settings',
  'projects.projects',
  'settings.business', 'settings.ledgers', 'settings.activity', 'settings.currencies',
  'settings.ai', 'settings.opening-balances', 'settings.plan',
  'reports.pl', 'reports.bs', 'reports.cf', 'reports.tb', 'reports.analysis', 'reports.summary',
  'reports.customer-statement', 'reports.aging', 'reports.budget', 'reports.vat-wht',
  'reports.draft', 'reports.ifrs', 'reports.statutory-remittance', 'reports.payroll-summary',
  'reports.project-profitability', 'reports.stock-valuation', 'reports.reorder-report',
  'reports.client-profitability', 'reports.hmo-receivables-aging', 'reports.pharmacy-stock-valuation',
])

const LEVELS = new Set(['view', 'edit'])

// Reports are read, never written, so an "edit" grant on one is meaningless
// and is stored as view rather than silently kept as something the app would
// then have to keep re-interpreting.
function cleanPermissions(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {}
  const out = {}
  for (const [key, level] of Object.entries(input)) {
    if (!RESOURCE_KEYS.has(key) || !LEVELS.has(level)) continue
    out[key] = key.startsWith('reports.') ? 'view' : level
  }
  return out
}

const escapeHtml = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

/**
 * Tells someone who already uses PRIXUM that an invite is waiting. A new
 * person needs no email: the owner hands them their password directly.
 *
 * Best effort. The invite is on their screen at their next sign-in either
 * way, so a mail failure must not fail the invite.
 */
async function emailInvite(supabaseAdmin, companyId, to) {
  if (!isEmailConfigured()) return false
  try {
    const { data: company } = await supabaseAdmin
      .from('company_profiles').select('legal_name').eq('id', companyId).maybeSingle()
    const name = (company?.legal_name || 'A company').replace(/[\r\n]+/g, ' ').slice(0, 120)
    const url = (process.env.FRONTEND_URL || '').trim().replace(/\/+$/, '')
    const link = url ? `${url}/dashboard` : ''
    await sendEmail({
      to,
      subject: `${name} invited you to their books on PRIXUM`,
      html: `<p>${escapeHtml(name)} has invited you to work on their books in PRIXUM.</p>`
        + `<p>Nothing is shared until you accept. ${link ? `<a href="${escapeHtml(link)}">Sign in</a>` : 'Sign in'} with your usual password to accept or decline.</p>`
        + '<p>If you were not expecting this, you can decline it or ignore this email.</p>',
      text: `${name} has invited you to work on their books in PRIXUM.\n\nNothing is shared until you accept. Sign in with your usual password to accept or decline${link ? `: ${link}` : '.'}\n\nIf you were not expecting this, you can decline it or ignore this email.`,
    })
    return true
  } catch (err) {
    console.error('Invite email failed:', err.message)
    return false
  }
}

router.get('/team', requireAuth, async (req, res) => {
  try {
    const supabaseAdmin = getAdminClient()
    const membership = await getOwnMembership(supabaseAdmin, req.user.id)
    if (!membership) {
      return res.status(404).json({ error: 'No active company membership found for this account.' })
    }

    const { data: members, error: membersError } = await supabaseAdmin
      .from('company_members')
      .select('id, user_id, role, status, invited_email, invited_name, created_at')
      .eq('company_id', membership.company_id)
      .order('created_at', { ascending: true })
    if (membersError) throw membersError

    const userIds = (members || []).map((m) => m.user_id)
    const { data: profiles, error: profilesError } = await supabaseAdmin
      .from('profiles')
      .select('id, email, full_name')
      .in('id', userIds)
    if (profilesError) throw profilesError
    const profileById = new Map((profiles || []).map((p) => [p.id, p]))

    const result = (members || []).map((m) => ({
      id: m.id,
      role: m.role,
      status: m.status,
      isSelf: m.user_id === req.user.id,
      email: profileById.get(m.user_id)?.email || m.invited_email || null,
      name: profileById.get(m.user_id)?.full_name || m.invited_name || null,
      createdAt: m.created_at,
    }))

    return res.json({ members: result, yourRole: membership.role })
  } catch (err) {
    console.error('Team list error:', err)
    return res.status(500).json({ error: 'Failed to load team members.' })
  }
})

router.post('/team/invite', requireAuth, teamWriteLimiter, async (req, res) => {
  try {
    const { email, name } = req.body
    if (!email || typeof email !== 'string' || !EMAIL_RE.test(email)) {
      return res.status(400).json({ error: 'A valid email address is required.' })
    }
    const normalizedEmail = email.trim().toLowerCase()
    const fullName = typeof name === 'string' ? name.trim().slice(0, 120) : ''
    if (!fullName) {
      return res.status(400).json({ error: "The teammate's name is required." })
    }

    const supabaseAdmin = getAdminClient()
    const membership = await getOwnMembership(supabaseAdmin, req.user.id)
    if (!membership) {
      return res.status(404).json({ error: 'No active company membership found for this account.' })
    }
    if (membership.role !== 'owner') {
      return res.status(403).json({ error: 'Only the company owner can invite teammates.' })
    }

    // Seat cap, checked BEFORE inviteUserByEmail so a company over its
    // limit never gets an email sent that it can't honour. Pending invites
    // count against the cap — they've effectively claimed their seat, and
    // ignoring them would let several invites go out at once and overshoot
    // the limit as they're accepted. This is a pre-check for a clean error
    // message; the real backstop is the enforce_user_limit trigger on
    // company_members itself (048_billing_and_entitlements.sql), which
    // fires regardless of what route inserted the row.
    const { data: seatLimit, error: seatLimitError } = await supabaseAdmin
      .rpc('plan_limit', { p_company: membership.company_id, p_metric: 'users' })
    if (seatLimitError) throw seatLimitError
    if (seatLimit !== null) {
      const { count, error: countError } = await supabaseAdmin
        .from('company_members')
        .select('id', { count: 'exact', head: true })
        .eq('company_id', membership.company_id)
      if (countError) throw countError
      if ((count || 0) >= seatLimit) {
        return res.status(402).json({
          error: `Your plan includes ${seatLimit} team member${seatLimit === 1 ? '' : 's'}. Upgrade your plan in Settings → Billing to invite more.`,
          upgradeMetric: 'users',
        })
      }
    }

    const { data: existingInvite } = await supabaseAdmin
      .from('company_members')
      .select('id')
      .eq('company_id', membership.company_id)
      .eq('invited_email', normalizedEmail)
      .maybeSingle()
    if (existingInvite) {
      return res.status(409).json({ error: 'That email is already in this company, or has an invite waiting.' })
    }

    // The account is created here with a password the owner hands over,
    // rather than emailed a magic link. Two reasons this suits the people
    // using PRIXUM: an owner adding a bookkeeper who is sitting beside them
    // does not have to wait on an inbox, and delivery failures — a typo, a
    // spam folder, a work address that blocks unknown senders — stop being a
    // silent dead end that only surfaces when the person says they never got
    // anything.
    //
    // email_confirm: true because the owner has vouched for the address by
    // typing it; there is no confirmation link to click, so leaving it
    // unconfirmed would block the sign-in this password exists for.
    const password = generatePassword()
    const { data: created, error: createError } = await supabaseAdmin.auth.admin.createUser({
      email: normalizedEmail,
      password,
      email_confirm: true,
      user_metadata: {
        full_name: fullName,
        // Read by the app on first sign-in to force a password change. The
        // owner has seen this password, so it is shared knowledge from the
        // moment it is created and must not stay in use.
        must_change_password: true,
      },
    })

    let invitedUser = created?.user
    if (createError) {
      // Already registered: they have their own password already, so a new
      // one is neither needed nor ours to set.
      const existing = await findUserByEmail(supabaseAdmin, normalizedEmail)
      if (!existing) {
        return res.status(400).json({ error: createError.message || 'Failed to create the account.' })
      }
      invitedUser = existing
    }

    const isNewAccount = !createError

    const { error: memberError } = await supabaseAdmin
      .from('company_members')
      .insert({
        company_id: membership.company_id,
        user_id: invitedUser.id,
        role: 'staff',
        // Pending until they accept it themselves, in the app, with
        // respond_to_company_invite() (migration 064). Every access rule
        // requires 'active', so until then this row grants nothing.
        status: 'invited',
        invited_email: normalizedEmail,
        invited_name: fullName,
        permissions: cleanPermissions(req.body?.permissions),
      })
    if (memberError) {
      if (memberError.code === '23505') {
        return res.status(409).json({ error: 'That person is already in this company, or has an invite waiting.' })
      }
      throw memberError
    }

    // The password is returned ONCE, and only to the owner who just created
    // the account. It is never stored anywhere readable and cannot be shown
    // again — a hash is all Supabase keeps. An existing account gets none,
    // because theirs was not changed.
    return res.status(201).json({
      invitedEmail: normalizedEmail,
      name: fullName,
      password: isNewAccount ? password : null,
      existingAccount: !isNewAccount,
      emailed: isNewAccount ? false : await emailInvite(supabaseAdmin, membership.company_id, normalizedEmail),
    })
  } catch (err) {
    console.error('Team invite error:', err)
    return res.status(500).json({ error: 'Failed to invite teammate.' })
  }
})

router.delete('/team/:memberId', requireAuth, teamWriteLimiter, async (req, res) => {
  try {
    const supabaseAdmin = getAdminClient()
    const membership = await getOwnMembership(supabaseAdmin, req.user.id)
    if (!membership) {
      return res.status(404).json({ error: 'No active company membership found for this account.' })
    }
    if (membership.role !== 'owner') {
      return res.status(403).json({ error: 'Only the company owner can remove teammates.' })
    }

    const { data: target, error: targetError } = await supabaseAdmin
      .from('company_members')
      .select('id, company_id, role')
      .eq('id', req.params.memberId)
      .maybeSingle()
    if (targetError) throw targetError
    if (!target || target.company_id !== membership.company_id) {
      return res.status(404).json({ error: 'Member not found.' })
    }
    // The owner's own row is always role 'owner' — this is what actually
    // blocks self-removal too, since the caller IS the owner here.
    if (target.role === 'owner') {
      return res.status(400).json({ error: 'The company owner can’t be removed.' })
    }

    const { error: deleteError } = await supabaseAdmin.from('company_members').delete().eq('id', target.id)
    if (deleteError) throw deleteError

    return res.status(204).send()
  } catch (err) {
    console.error('Team remove error:', err)
    return res.status(500).json({ error: 'Failed to remove teammate.' })
  }
})

module.exports = router
