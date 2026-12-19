// Central authorization rules. Every data surface funnels through these helpers:
// list, search, direct URL, API, export and document preview.
//
// OWNER / EDITOR: full book (EDITOR can enter data, cannot change users or money release).
// ISO: read-only, only accounts assigned to their partner.
// REFERRAL: read-only, same scoping, narrower field set (no processor/MID/deposits/documents).

export const ROLES = ['OWNER', 'EDITOR', 'ISO', 'REFERRAL'];

export function isStaff(user) {
  return user.role === 'OWNER' || user.role === 'EDITOR';
}

export function isPartnerScoped(user) {
  return user.role === 'ISO' || user.role === 'REFERRAL';
}

/**
 * SQL fragment restricting processing_accounts rows visible to `user`.
 * Appends params to `params` and returns a boolean SQL expression over `alias`.
 */
export function accountVisibilitySql(user, params, alias = 'pa') {
  if (isStaff(user)) return 'true';
  params.push(user.partner_id);
  const i = params.length;
  // Current portfolio only: a reassigned account leaves the previous partner's book.
  return `exists (select 1 from assignments a where a.processing_account_id = ${alias}.id and a.partner_id = $${i} and a.effective_to is null)`;
}

/** Fields a role may see on an account. Referral partners get the narrow view. */
export function accountFieldsFor(user) {
  if (isStaff(user)) {
    return ['id', 'business_id', 'location_id', 'processor', 'mid', 'status', 'opened_on', 'closed_on',
      'house_approved', 'notes', 'created_at', 'business_name', 'legal_name', 'location_name', 'city', 'region',
      'partner_name', 'partner_code', 'split_pct', 'assignment_id', 'effective_from'];
  }
  if (user.role === 'ISO') {
    return ['id', 'business_id', 'location_id', 'processor', 'mid', 'status', 'opened_on', 'closed_on',
      'house_approved', 'created_at', 'business_name', 'location_name', 'city', 'region',
      'partner_name', 'partner_code', 'split_pct', 'assignment_id', 'effective_from'];
  }
  // REFERRAL: no processor, no MID, no house flag, no internal notes.
  return ['id', 'business_id', 'location_id', 'status', 'created_at', 'business_name', 'location_name', 'city',
    'region', 'partner_name', 'partner_code', 'split_pct', 'assignment_id', 'effective_from'];
}

export function pick(obj, fields) {
  const out = {};
  for (const f of fields) if (f in obj) out[f] = obj[f];
  return out;
}

/** Capability checks used by routes. */
export const can = {
  manageUsers: (u) => u.role === 'OWNER',
  managePartners: (u) => u.role === 'OWNER',
  writeAccounts: (u) => u.role === 'OWNER' || u.role === 'EDITOR',
  importFiles: (u) => u.role === 'OWNER' || u.role === 'EDITOR',
  approveCorrections: (u) => u.role === 'OWNER',
  publishPayOrders: (u) => u.role === 'OWNER',
  applyDeposits: (u) => u.role === 'OWNER' || u.role === 'EDITOR',
  verifyHolds: (u) => u.role === 'OWNER',
  releasePayout: (u) => u.role === 'OWNER',
  viewDocuments: (u) => u.role !== 'REFERRAL',
  exportRaw: (u) => u.role !== 'REFERRAL',
  viewAudit: (u) => u.role === 'OWNER',
};
