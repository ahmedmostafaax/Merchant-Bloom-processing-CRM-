import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, seedDemo, dbQuery, closePool } from './helpers.js';
import { applyDeposit } from '../server/domain/deposits.js';

/**
 * Apply two different deposits for the same processor and month at the same moment and report the
 * open SHORTFALL holds that are left behind. Each deposit is its own row, so locking the deposit row
 * does not serialise anything; the month has to be the unit of serialisation.
 */
async function raceOnce(owner, processor, month) {
  const account = (await dbQuery('select id from processing_accounts where processor = $1 limit 1', [processor])).rows[0];
  await dbQuery(
    `insert into residual_lines (processing_account_id, processor, mid, month, source_line_id, net_cents)
     values ($1,$2,'001',$3,$4,100000)`,
    [account.id, processor, month, `RACE-${processor}-${month}`],
  );
  const ids = [];
  for (const [i, amount] of [30000, 30000].entries()) {
    const r = await dbQuery(
      `insert into deposits (processor, month, reference, amount_cents) values ($1,$2,$3,$4) returning id`,
      [processor, month, `RACE-${processor}-${month}-${i}`, amount],
    );
    ids.push(r.rows[0].id);
  }
  await Promise.all(ids.map((id) => applyDeposit(owner, id)));
  const holds = await dbQuery(
    `select amount_cents from holds where kind = 'SHORTFALL' and status = 'open' and processor = $1 and month = $2`,
    [processor, month],
  );
  return holds.rows;
}

test('two deposits for one processor and month cannot each raise a shortfall hold', async (t) => {
  await freshDb();
  await seedDemo();
  t.after(closePool);
  const owner = (await dbQuery("select * from users where email = 'owner@merchantbloom.test'")).rows[0];

  // Three rounds: a race that is only sometimes lost is still a race.
  for (const [processor, month] of [['Alpha', '2026-11'], ['Beta', '2026-10'], ['Beta', '2026-09']]) {
    const holds = await raceOnce(owner, processor, month);
    assert.equal(holds.length, 1, `${processor} ${month}: exactly one open shortfall hold`);
    assert.equal(Number(holds[0].amount_cents), 40000, `${processor} ${month}: the hold carries the final gap`);
  }
});
