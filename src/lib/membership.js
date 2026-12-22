/**
 * The caller's membership of the company they are currently working in.
 *
 * Someone can belong to several companies (an accountant, a group), so this
 * must not assume one row. It answers the same company the database's own
 * current_company() does: the one chosen in the switcher, else the oldest.
 */
async function getOwnMembership(supabaseAdmin, userId) {
  const { data, error } = await supabaseAdmin
    .from('company_members')
    .select('company_id, role, permissions, created_at')
    .eq('user_id', userId)
    .eq('status', 'active')
    .order('created_at', { ascending: true })
  if (error) throw error
  if (!data?.length) return null
  if (data.length === 1) return data[0]
  const { data: profile } = await supabaseAdmin
    .from('profiles').select('active_company_id').eq('id', userId).maybeSingle()
  return data.find((m) => m.company_id === profile?.active_company_id) || data[0]
}

/** Mirrors the database's can_view / can_edit for a membership row. */
function hasPermission(membership, resource, level = 'view') {
  if (!membership) return false
  if (membership.role === 'owner') return true
  const held = membership.permissions?.[resource]
  return level === 'edit' ? held === 'edit' : held === 'view' || held === 'edit'
}

module.exports = { getOwnMembership, hasPermission }
