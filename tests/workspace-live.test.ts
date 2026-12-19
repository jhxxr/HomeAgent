import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync, constants } from 'node:sqlite';
import { checkReport, main, parseOptions, usageTotals } from '../scripts/test-workspace-live.mjs';

test('workspace live probe requires an explicit distinct pair and cannot run by accident', async () => {
  for (const args of [[], ['--live', '--help'], ['--live'], ['--live', '--writer', 'claude'],
    ['--live', '--writer', 'claude', '--reviewer', 'claude'], ['--fixture', '--live'],
    ['--live', '--writer', 'codex', '--reviewer', 'pi'], ['--live', '--writer', 'claude', '--reviewer', 'codex', '--unknown']]) {
    const { report } = await main(args);
    assert.equal(report.live, false); assert.equal(report.modelPromptsSent, 0);
  }
  assert.equal(parseOptions(['--fixture', '--independent-delivery']).mode, 'fixture');
  assert.equal(parseOptions(['--fixture', '--direct-delivery']).direct, true);
  assert.equal(parseOptions(['--fixture', '--direct-delivery', '--independent-delivery']).mode, 'invalid');
  assert.equal(parseOptions(['--live', '--writer', 'claude', '--reviewer', 'codex', '--direct-delivery']).mode, 'invalid');
  const explicit = parseOptions(['--live', '--writer', 'claude', '--reviewer', 'codex', '--claude-safe-user', '--independent-delivery']);
  assert.equal(explicit.mode, 'live'); assert.equal(explicit.safeUser, true); assert.equal(explicit.independent, true);
  assert.equal(parseOptions(['--live', '--writer', 'pi', '--reviewer', 'codex']).safeUser, false);
});

test('live probe does not invent usage or a price when any session omitted its telemetry', () => {
  const claude = { usage: { inputTokens: 12, outputTokens: 7, estimatedUsd: 0.05 } };
  const codex = { usage: { inputTokens: 40, outputTokens: 5 } };
  assert.deepEqual(usageTotals([claude, codex]), { inputTokens: 52, outputTokens: 12, estimatedUsd: null, sessionsWithUsage: 2 });
  assert.deepEqual(usageTotals([claude, { usage: null }]), { inputTokens: null, outputTokens: null, estimatedUsd: null, sessionsWithUsage: 1 });
  assert.equal(usageTotals([]).estimatedUsd, null);
});

test('the independent SQL verifier rejects wrong output, side effects and unsupported queries', t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  db.exec('CREATE TABLE orders(region TEXT NOT NULL, status TEXT NOT NULL, amount_cents INTEGER NOT NULL);');
  const sql = "SELECT region, COUNT(*) AS paid_orders, SUM(amount_cents) AS paid_cents FROM orders WHERE status='paid' GROUP BY region ORDER BY region;";
  assert.equal(checkReport(sql, db, constants), 4);
  for (const wrong of [sql.replace("WHERE status='paid'", ''), sql.replace('COUNT(*)', 'COUNT(DISTINCT amount_cents)'),
    sql.replace('paid_cents', 'cents'), sql.replace('ORDER BY region', 'ORDER BY region DESC'),
    sql.replace('SUM(amount_cents)', 'random()'), sql.replace('FROM orders', 'FROM orders JOIN orders'),
    'SELECT * FROM sqlite_master;', `${sql} DROP TABLE orders;`, 'DELETE FROM orders;', 'SELECT 1;'.repeat(150)]) {
    assert.throws(() => checkReport(wrong, db, constants));
  }
  assert.equal(checkReport(sql, db, constants), 4);
});
