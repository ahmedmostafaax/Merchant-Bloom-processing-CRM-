import { many } from '../db.js';

const TARGET_HOURS = { urgent: 1, high: 4, normal: 24, low: 72 };
const DEFAULT_CHECKLIST = [
  'Acknowledge the merchant',
  'Confirm the MID, location and terminal',
  'Reproduce the issue or request evidence',
  'Reply with the fix or the next step',
];

function priorityFor(text) {
  const t = String(text || '').toLowerCase();
  if (/(urgent|down|outage|offline|not working|stopped settling|fraud)/.test(t)) return 'urgent';
  if (/(chargeback|dispute|terminal|declined|batch|settlement)/.test(t)) return 'high';
  if (/(statement|report|question)/.test(t)) return 'low';
  return 'normal';
}

/**
 * Route an inbound support message to a merchant and a MID.
 * One clear match routes it. Anything ambiguous goes to review with the candidates attached,
 * so a message is never attached to the wrong merchant by guesswork.
 */
export async function routeSupportMessage({ subject, body, fromEmail }) {
  const text = `${subject || ''} ${body || ''}`;
  const mids = [...new Set((text.match(/\b\d{3,12}\b/g) || []))];

  const accounts = mids.length
    ? await many(
      `select pa.id, pa.processor, pa.mid, pa.business_id, b.legal_name as business_name, l.name as location_name
         from processing_accounts pa join businesses b on b.id = pa.business_id
         left join locations l on l.id = pa.location_id
        where pa.mid = any($1::text[])`,
      [mids],
    )
    : [];

  const contacts = fromEmail
    ? await many(
      `select c.id, c.name, c.email, c.business_id, b.legal_name as business_name
         from contacts c join businesses b on b.id = c.business_id
        where lower(c.email) = lower($1)`,
      [fromEmail],
    )
    : [];

  const priority = priorityFor(text);
  const targetHours = TARGET_HOURS[priority];
  const base = {
    priority,
    response_target_hours: targetHours,
    checklist: DEFAULT_CHECKLIST,
    matched_mids: mids,
  };

  if (accounts.length === 1) {
    const a = accounts[0];
    const contact = contacts.find((c) => c.business_id === a.business_id) || contacts[0] || null;
    return {
      ...base, route_status: 'routed', candidates: [],
      processing_account_id: a.id, business_id: a.business_id, contact_id: contact ? contact.id : null,
      reason: `One MID matched (${a.processor} ${a.mid}) at ${a.business_name}${a.location_name ? ` / ${a.location_name}` : ''}`,
    };
  }

  // The same MID can exist at two processors. If the message names one of them, that settles it.
  if (accounts.length > 1) {
    const lower = text.toLowerCase();
    const narrowed = accounts.filter((a) => a.processor && lower.includes(String(a.processor).toLowerCase()));
    if (narrowed.length === 1) {
      const a = narrowed[0];
      const contact = contacts.find((c) => c.business_id === a.business_id) || contacts[0] || null;
      return {
        ...base, route_status: 'routed', candidates: [],
        processing_account_id: a.id, business_id: a.business_id, contact_id: contact ? contact.id : null,
        reason: `MID ${a.mid} matched at more than one processor; the message names ${a.processor}, so it routed there`,
      };
    }
  }

  if (accounts.length > 1) {
    return {
      ...base, route_status: 'needs_review', processing_account_id: null, business_id: null, contact_id: null,
      candidates: accounts.map((a) => ({ kind: 'account', id: a.id, label: `${a.processor} ${a.mid} - ${a.business_name}` })),
      reason: `${accounts.length} MIDs matched; a person must pick the right one`,
    };
  }

  if (contacts.length === 1) {
    const c = contacts[0];
    return {
      ...base, route_status: 'routed', business_id: c.business_id, contact_id: c.id, processing_account_id: null,
      candidates: [], reason: `Sender is the contact for ${c.business_name}`,
    };
  }

  if (contacts.length > 1) {
    return {
      ...base, route_status: 'needs_review', processing_account_id: null, business_id: null, contact_id: null,
      candidates: contacts.map((c) => ({ kind: 'business', id: c.business_id, label: c.business_name })),
      reason: 'The sender is a contact for more than one business',
    };
  }

  return {
    ...base, route_status: 'needs_review', processing_account_id: null, business_id: null, contact_id: null,
    candidates: [], reason: 'No MID in the message and the sender is not a known contact',
  };
}
