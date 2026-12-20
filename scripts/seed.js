import fs from 'node:fs';
import path from 'node:path';
import { pool, one, many, withAdvisoryLock } from '../server/db.js';
import { migrate } from './migrate.js';
import { hashPassword } from '../server/auth.js';
import { importAccounts } from '../server/domain/imports.js';

const SEED_DIR = path.resolve(process.cwd(), 'seeds');
const MIN_PASSWORD = 12;

/**
 * The seed creates the demo accounts with a password the operator chooses. There is no default: a
 * deployment that shipped a known password would hand the owner role to anyone who read the docs.
 * Seeding a production database is refused as well, because the only reason to do it there is the
 * synthetic demo deployment, and that has to be asked for deliberately.
 */
export function assertSeedAllowed(env = process.env) {
  const password = String(env.SEED_PASSWORD || '');
  if (!password.trim()) {
    throw new Error('SEED_PASSWORD must be set: the demo seed has no default password. Choose 12 or more characters, the same rule every account gets.');
  }
  if (password.length < MIN_PASSWORD) {
    throw new Error(`SEED_PASSWORD must be at least ${MIN_PASSWORD} characters, the same rule every account gets.`);
  }
  if (env.NODE_ENV === 'production' && env.SEED_ALLOW_IN_PRODUCTION !== 'true') {
    throw new Error('Refusing to seed in production: a deployment must never come up with a demo owner account. For the synthetic demo deployment only, set SEED_ALLOW_IN_PRODUCTION=true alongside SEED_DEMO=true and a SEED_PASSWORD you chose.');
  }
  return password;
}

const TABLES = ['payouts', 'holds', 'deposit_applications', 'deposits', 'pay_order_lines', 'pay_order_terms',
  'pay_order_versions', 'corrections', 'residual_lines', 'import_rows', 'import_batches', 'exceptions',
  'lead_stage_history', 'leads', 'documents', 'terminals', 'assignments', 'processing_accounts', 'locations',
  'contacts', 'business_owners', 'businesses', 'legal_owners', 'audit_log', 'login_attempts', 'users', 'partners'];

async function reset() {
  // Every table except the migration ledger, so a standalone log table (signature_events) cannot
  // survive a reset and swallow a legitimate retry as a duplicate.
  const { rows } = await pool.query(
    `select tablename from pg_tables where schemaname = 'public' and tablename <> 'schema_migrations'`,
  );
  if (!rows.length) return;
  await pool.query(`truncate ${rows.map((r) => `"${r.tablename}"`).join(', ')} restart identity cascade`);
}

async function createUserWith(password, { email, name, role, partnerId = null, mfa = false }) {
  const row = await one(
    `insert into users (email, name, role, partner_id, password_hash, mfa_secret)
     values ($1,$2,$3,$4,$5,$6) returning *`,
    [email, name, role, partnerId, hashPassword(password), null],
  );
  return row;
}

export async function seed(opts = {}) {
  const password = assertSeedAllowed();
  // Two instances booting with SEED_DEMO=true at the same moment must not both seed: the check for
  // existing users and the inserts that follow it have to be one step.
  return withAdvisoryLock('merchant-bloom:seed', () => seedLocked(password, opts));
}

async function seedLocked(password, { resetFirst = false, accountsCsv = true } = {}) {
  const createUser = (user) => createUserWith(password, user);
  await migrate({ silent: true });
  const existing = await one('select count(*)::int as n from users');
  if (existing.n > 0 && !resetFirst) {
    console.log('users already exist - nothing seeded (use --reset to rebuild the demo)');
    return { skipped: true };
  }
  if (resetFirst) await reset();

  const partners = {};
  for (const p of [
    { code: 'A', name: 'Atlas ISO Partners', kind: 'ISO', pct: 40 },
    { code: 'B', name: 'Beacon Sales Group', kind: 'ISO', pct: 30 },
    { code: 'R', name: 'Referral Partners LLC', kind: 'REFERRAL', pct: 10 },
    { code: 'HOUSE', name: 'Merchant Bloom House', kind: 'HOUSE', pct: 0 },
  ]) {
    partners[p.code] = await one(
      `insert into partners (code, name, kind, default_split_pct) values ($1,$2,$3,$4) returning *`,
      [p.code, p.name, p.kind, p.pct],
    );
  }

  const owner = await createUser({ email: 'owner@merchantbloom.test', name: 'Vladimir (owner)', role: 'OWNER' });
  const editor = await createUser({ email: 'editor@merchantbloom.test', name: 'Staff editor', role: 'EDITOR' });
  const isoA = await createUser({ email: 'iso.a@merchantbloom.test', name: 'ISO A partner', role: 'ISO', partnerId: partners.A.id });
  const isoB = await createUser({ email: 'iso.b@merchantbloom.test', name: 'ISO B partner', role: 'ISO', partnerId: partners.B.id });
  // The referral partner sits on partner A's accounts so the narrow view can be compared
  // side by side with the ISO view of the same merchant.
  const referral = await createUser({ email: 'referral@merchantbloom.test', name: 'Referral partner', role: 'REFERRAL', partnerId: partners.A.id });

  // Processor sources for B2: the entitlement matrix starts as unknown until the client confirms it.
  for (const proc of ['PayArc', 'WOW/Netevia', 'Luqra']) {
    const src = await one(
      `insert into processor_sources (processor, program, access_method, entitlement_status, credentials_needed, latency_note, history_note, cost_note, notes)
       values ($1,$2,'unknown','unconfirmed',$3,$4,$5,$6,$7) returning *`,
      [proc, 'Merchant Bloom', 'To be confirmed with the provider or program',
        'Unknown until a feed is confirmed', 'Confirm how many months of history the feed exposes',
        'Confirm any per-record or monthly fee', 'Access is not assumed: a connection alone does not prove entitlement'],
    );
    for (const dt of ['boarding', 'application_status', 'settled_volume', 'deposits', 'chargebacks', 'residual']) {
      await one(
        `insert into processor_capabilities (source_id, data_type, available) values ($1,$2,'unknown')`,
        [src.id, dt],
      );
    }
  }

  const legalOwner = await one(
    `insert into legal_owners (name, entity_type, tax_id_last4, email, phone)
     values ('Riverside Holdings LLC','LLC','4821','ap@riverside.test','+1 555 0100') returning *`,
  );
  const business = await one(
    `insert into businesses (legal_name, dba_name, legal_owner_id, status)
     values ('Riverside Hospitality Group LLC','Riverside Group',$1,'active') returning *`,
    [legalOwner.id],
  );
  await one(
    `insert into business_owners (business_id, legal_owner_id, is_primary, since) values ($1,$2,true,'2024-03-01')`,
    [business.id, legalOwner.id],
  );
  await many(
    `insert into contacts (business_id, name, role, email, phone) values
      ($1,'Dana Whitfield','Controller','dana@riverside.test','+1 555 0111'),
      ($1,'Sam Ortiz','Operations','sam@riverside.test','+1 555 0112') returning *`,
    [business.id],
  );

  let importResult = { summary: { added: 0, duplicates: 0, exceptions: 0 } };
  if (accountsCsv) {
    const csvText = fs.readFileSync(path.join(SEED_DIR, '00_accounts.csv'), 'utf8');
    importResult = await importAccounts(owner, { filename: '00_accounts.csv', csv: csvText });
  }

  // Terminals on two accounts (synthetic serials).
  const alpha = await one(`select id from processing_accounts where processor = 'Alpha' and mid = '001'`);
  const beta1 = await one(`select id from processing_accounts where processor = 'Beta' and mid = '001'`);
  if (alpha) {
    await one(`insert into terminals (processing_account_id, serial, model, status, installed_on)
               values ($1,'TERM-SYN-0001','Verifone VX520','installed','2026-04-02') returning id`, [alpha.id]);
  }
  if (beta1) {
    await one(`insert into terminals (processing_account_id, serial, model, status, installed_on)
               values ($1,'TERM-SYN-0002','Ingenico Lane 3000','installed','2026-05-19') returning id`, [beta1.id]);
  }

  // Synthetic documents (text files, preview only - never real identity or bank papers).
  await one(
    `insert into documents (business_id, processing_account_id, name, storage_key, mime_type, byte_size, uploaded_by)
     values ($1,$2,'November statement summary (synthetic)','statement-summary.txt','text/plain',900,$3) returning id`,
    [business.id, alpha ? alpha.id : null, owner.id],
  );
  await one(
    `insert into documents (business_id, name, storage_key, mime_type, byte_size, uploaded_by)
     values ($1,'Signed processing agreement (synthetic)','processing-agreement.txt','text/plain',700,$2) returning id`,
    [business.id, owner.id],
  );

  // A small lead pipeline so A2 has something to click.
  const leads = [
    { name: 'Harborview Coffee Co.', stage: 'QUALIFICATION', partner: partners.A.id, source: 'Referral' },
    { name: 'Northgate Auto Care', stage: 'SUBMISSION', partner: partners.B.id, source: 'Cold outreach' },
    { name: 'Lakeside Pharmacy', stage: 'DOCUMENTATION', partner: null, source: 'Website form' },
  ];
  for (const l of leads) {
    const lead = await one(
      `insert into leads (business_name, contact_name, email, source, stage, partner_id, owner_user_id)
       values ($1,$2,$3,$4,$5,$6,$7) returning *`,
      [l.name, 'Contact', `${l.name.split(' ')[0].toLowerCase()}@example.test`, l.source, l.stage, l.partner, editor.id],
    );
    await one(
      `insert into lead_stage_history (lead_id, from_stage, to_stage, reason, changed_by)
       values ($1,null,$2,'Seeded demo lead',$3)`, [lead.id, l.stage, editor.id],
    );
  }

  return {
    users: { owner: owner.email, editor: editor.email, isoA: isoA.email, isoB: isoB.email, referral: referral.email },
    accounts_import: importResult.summary,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const resetFirst = process.argv.includes('--reset');
  seed({ resetFirst })
    .then((r) => { console.log(JSON.stringify(r, null, 2)); return pool.end(); })
    .catch((err) => { console.error(err); process.exit(1); });
}
