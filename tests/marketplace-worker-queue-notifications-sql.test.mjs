import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

test('queue signals are scoped, transactional and emitted only when work becomes due', async () => {
  assert.ok(process.env.PGLITE_MODULE, 'Run with scripts/smart-test-runner.mjs');
  const { PGlite } = await import(pathToFileURL(process.env.PGLITE_MODULE).href);
  const db = new PGlite();
  const signals = [];
  const incoming = 'marketplace_worker_incoming';
  const outgoing = 'marketplace_worker_outgoing';

  try {
    await db.exec(`
      create role producer;
      create table marketplace_activities (status text, next_attempt_at timestamptz, note text);
      create table outgoing_marketplace_activities (like marketplace_activities);
      grant insert, select, update on marketplace_activities, outgoing_marketplace_activities to producer;
    `);
    await db.exec(readFileSync('supabase/migrations/20261218030142_marketplace_worker_queue_notifications.sql', 'utf8'));
    for (const channel of [incoming, outgoing]) {
      await db.listen(channel, (payload) => signals.push([channel, payload]));
    }
    await db.exec('set role producer');

    async function expectSignals(sql, expected) {
      signals.length = 0;
      await db.exec(sql);
      assert.deepEqual(signals, expected.map((channel) => [channel, '']));
    }
    await expectSignals(`
      begin;
      insert into marketplace_activities values ('queued', now()), ('queued', now());
      insert into outgoing_marketplace_activities values ('retry', now());
      commit;
    `, [incoming, outgoing]);
    await expectSignals("begin; insert into marketplace_activities values ('queued', now()); rollback;", []);
    await expectSignals(`
      update marketplace_activities set note = 'metadata';
      update marketplace_activities set status = 'queued';
      update marketplace_activities set status = 'processing';
      update marketplace_activities set status = 'retry', next_attempt_at = now() + interval '1 minute';
      update outgoing_marketplace_activities set status = 'completed';
    `, []);
    await expectSignals('update marketplace_activities set next_attempt_at = now();', [incoming]);
    await expectSignals("update outgoing_marketplace_activities set status = 'retry', next_attempt_at = now();", [outgoing]);
  } finally {
    await db.close();
  }
});
