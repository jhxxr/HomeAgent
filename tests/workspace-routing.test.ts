import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { chooseWorkspaceRoute } from '../src/runtime/workspace-routing.js';
import { unavailableEngines } from '../src/runtime/workspace-failover.js';
import { workPreferencesSchema, type Work, type WorkRoute, type WorkRun, type WorkTask } from '../src/shared/workspace.js';

type Engine = WorkRoute['harness'];
function scenario() {
  const task: WorkTask = { id: 'next', kind: 'implementation', title: 'Next', instructions: 'Build', dependsOn: [],
    conditionIds: [], status: 'running', attempts: 1, evidenceIds: [] };
  const work: Work = { id: randomUUID(), sessionId: randomUUID(), scopeKey: 'runner:project', revision: 2, revisions: [],
    title: 'Work', plan: 'Test', goal: 'Deliver', constraints: [], materials: [], acceptanceConditions: [], decisions: [],
    tasks: [task], preferences: workPreferencesSchema.parse({ routing: 'adaptive', allowedHarnesses: ['codex', 'pi'] }),
    status: 'running', usage: { runs: 0, wallTimeMs: 0 }, artifacts: [], evidence: [], history: [], acceptedAt: 1, updatedAt: 1 };
  let time = 0;
  const sample = (harness: Engine, adapterMs: number, tokens?: number, promptBytes = 4000): WorkRun => {
    const eventId = randomUUID();
    return { workId: work.id, eventId, executionId: eventId, revision: 1, taskId: `task${++time}`, finishedAt: time,
      status: 'finished', outcome: 'completed', verified: true, route: { harness, kind: task.kind, reason: 'assignment' },
      metrics: { kind: 'adapter', adapterMs, promptBytes, ...(tokens === undefined ? {} : { usage: { inputTokens: tokens, outputTokens: 20 } }) } };
  };
  const pair = (...args: Parameters<typeof sample>) => [sample(...args), sample(...args)];
  const choose = (runs: WorkRun[], available: Engine[] = ['pi', 'codex', 'claude']) =>
    chooseWorkspaceRoute(work, task, available, 'codex', runs);
  return { work, task, sample, pair, choose };
}

test('recent, similarly sized verified calls use median latency, not a single outlier or arbitrary provider order', () => {
  const { pair, sample, choose } = scenario();
  const history = [...pair('codex', 7000), ...pair('pi', 2500), sample('pi', 90000), sample('codex', 5500)];
  const route = choose(history);
  assert.equal(route.harness, 'pi'); assert.equal(route.reason, 'latency');
  assert.deepEqual(route.selection?.candidates.map(item => [item.harness, item.measured, item.medianMs, item.medianTokens]),
    [['codex', 3, 7000, undefined], ['pi', 3, 2500, undefined]]);
  assert.deepEqual(choose([...history].reverse()), route);
  assert.equal(JSON.stringify(route).includes(history[0]!.eventId), false);
  assert.equal(choose([...pair('codex', 7000), ...pair('pi', 2500, undefined, 12000)]).reason, 'default');
  assert.equal(choose([...pair('codex', 7000), ...pair('pi', 2500)], ['codex']).reason, 'default');
});

test('close latencies use total tokens only with complete measurement coverage and a material saving', () => {
  const { pair, sample, choose } = scenario();
  const baseline = pair('codex', 5000, 3000);
  const lower = pair('pi', 5500, 1400);
  const chosen = choose([...baseline, ...lower]);
  assert.equal(chosen.harness, 'pi'); assert.equal(chosen.reason, 'tokens');
  assert.deepEqual(chosen.selection?.candidates.map(item => item.medianTokens), [3020, 1420]);
  assert.equal(choose([...baseline, ...pair('pi', 5100, 2950)]).reason, 'default');
  assert.equal(choose([...baseline, ...pair('pi', 9000, 200)]).reason, 'latency');
  assert.equal(choose([...baseline, lower[0]!, sample('pi', 4800)]).reason, 'default');
  assert.equal(choose([...baseline, lower[0]!, lower[0]!]).selection?.by, 'history', 'duplicate receipts cannot supply a second sample');
  assert.equal(choose([...pair('codex', 500), ...pair('pi', 300)]).reason, 'default', 'small timing jitter must not switch engines');
});

test('verification reliability and current live load outrank savings; other work, revisions and stages cannot skew the measurements', () => {
  const { work, pair, sample, choose } = scenario();
  const history = [...pair('codex', 7000, 5000), ...pair('pi', 1100, 200)];
  const failed = { ...sample('pi', 1, 1), verified: false };
  const safer = choose([...history, failed]);
  assert.equal(safer.harness, 'codex'); assert.equal(safer.reason, 'history');
  assert.deepEqual(safer.selection?.candidates.map(item => [item.passed, item.attempts, item.measured]), [[2, 2, 2], [2, 3, 2]]);
  const busy: WorkRun = { ...sample('pi', 1), revision: work.revision, status: 'running', route: { kind: 'planning', harness: 'pi', reason: 'assignment' } };
  const spread = choose([...history, busy, busy]);
  assert.equal(spread.harness, 'codex'); assert.equal(spread.reason, 'load');
  assert.equal(spread.selection?.candidates[1]?.active, 1);
  const noise: WorkRun[] = [
    { ...busy, revision: 1 }, { ...busy, workId: randomUUID() }, { ...failed, revision: work.revision + 1 },
    { ...failed, workId: randomUUID() }, { ...failed, status: 'superseded' }, { ...failed, status: 'queued' },
    { ...failed, route: { ...failed.route!, kind: 'review' } }, { ...failed, route: { ...failed.route!, model: 'overridden' } },
    { ...failed, diagnosis: { code: 'uncertain', title: 'Unconfirmed check', guidance: 'Inspect', requiresInspection: true } },
    { ...failed, outcome: 'deferred' }, { ...failed, verified: undefined }, { ...failed, metrics: { kind: 'runner' } },
  ];
  assert.deepEqual(choose([...history, ...noise]), choose(history));
});

test('economy prefers measured token savings within a bounded delay, never before reliability or an explicit choice', () => {
  const { work, task, pair, sample, choose } = scenario();
  const fast = pair('codex', 5000, 4500), lean = pair('pi', 8200, 1100);
  const history = [...fast, ...lean];
  assert.equal(choose(history).harness, 'codex');
  work.preferences.economy = true;
  const decision = choose(history);
  assert.equal(decision.harness, 'pi'); assert.equal(decision.selection?.by, 'tokens');
  assert.equal(chooseWorkspaceRoute(work, task, ['pi', 'codex'], 'codex', history, undefined, 6000).harness, 'codex');
  assert.equal(choose([...fast, ...pair('pi', 10001, 100)]).harness, 'codex');
  assert.equal(choose([...fast, ...pair('pi', 8100)]).harness, 'codex');
  assert.equal(choose([...fast, ...pair('pi', 8100, 4400)]).harness, 'codex');
  assert.equal(choose([...fast, ...pair('pi', 8100, 500, 18000)]).harness, 'codex');
  assert.equal(choose([...history, { ...sample('pi', 8200, 800), verified: false }]).reason, 'history');
  work.usage.wallTimeMs = work.preferences.maxWallTimeMs - 6000;
  assert.equal(choose(history).harness, 'codex');
  work.usage.wallTimeMs = 0;
  task.harness = 'codex'; assert.equal(choose(history).reason, 'assignment');
  task.route = { harness: 'codex', kind: task.kind, reason: 'assignment' };
  assert.equal(choose(history).reason, 'resume');
});

test('resumes, approvals and invalid counters cannot masquerade as cheap new calls', () => {
  const { pair, sample, choose } = scenario();
  const baseline = pair('codex', 5000, 3000);
  const cheap = sample('pi', 5, 1);
  const invalid: WorkRun[] = [
    { ...cheap, route: { ...cheap.route!, reason: 'resume' } },
    { ...cheap, executionId: randomUUID() }, { ...cheap, metrics: undefined },
    { ...cheap, metrics: { kind: 'adapter', adapterMs: -5, promptBytes: 4000 } },
    { ...cheap, metrics: { kind: 'adapter', adapterMs: 200, promptBytes: 4000, usage: { inputTokens: -5, outputTokens: 10 } } },
  ];
  for (const item of invalid) {
    const choice = choose([...baseline, sample('pi', 50, 5), item]);
    assert.equal(choice.harness, 'codex'); assert.equal(choice.reason, 'default');
  }
});

test('failover isolation is revision-local, short lived and never changes pinned or resumed engines', () => {
  const { work, task, sample, choose } = scenario(), now = Date.now();
  const failed: WorkRun = { ...sample('codex', 44), revision: 2, outcome: 'failed', finishedAt: now, verified: undefined,
    diagnosis: { code: 'network', title: 'Failure', guidance: 'Check', requiresInspection: true },
    route: { harness: 'codex', kind: 'implementation', reason: 'default' } };
  assert.equal(choose([failed]).harness, 'codex');
  work.preferences.failover = true;
  assert.equal(choose([failed]).reason, 'isolation'); assert.equal(choose([failed]).harness, 'pi');
  assert.equal(choose([{ ...failed, revision: 1 }]).harness, 'codex');
  assert.equal(choose([{ ...failed, workId: randomUUID() }]).harness, 'codex');
  assert.equal(unavailableEngines(work, [failed], now + 300000).size, 0);
  assert.equal(unavailableEngines(work, [failed], now + 299999).has('codex'), true);
  task.harness = 'codex'; assert.equal(choose([failed]).reason, 'assignment');
  task.route = { harness: 'codex', kind: 'implementation', reason: 'default' };
  assert.equal(choose([failed]).reason, 'resume'); assert.equal(choose([failed]).harness, 'codex');
  for (const options of [{ failover: true }, { failover: true, routing: 'adaptive', preferredHarness: 'pi' },
    { failover: true, routing: 'adaptive', allowedHarnesses: ['pi', 'pi'] }]) {
    assert.equal(workPreferencesSchema.safeParse(options).success, false);
  }
});

test('the latest eight verdicts per engine age out obsolete performance without changing earlier decisions', () => {
  const { pair, sample, choose } = scenario();
  const older = [...pair('pi', 1000), ...pair('codex', 5000)];
  const first = choose(older);
  const recent = Array.from({ length: 8 }, () => [sample('codex', 2000), sample('pi', 6000)]).flat();
  const final = choose([...older, ...recent]);
  assert.equal(final.harness, 'codex'); assert.equal(final.reason, 'latency');
  assert.deepEqual(final.selection?.candidates.map(item => item.attempts), [8, 8]);
  assert.equal(first.selection?.candidates[1]?.medianMs, 1000);
  assert.equal(first.harness, 'pi');
});

test('effective dependency authors cannot win independent checks on speed; pins and sessions never re-rank', () => {
  const { work, task, pair, choose } = scenario();
  work.preferences.allowedHarnesses.push('claude');
  const author: WorkTask = { ...task, id: 'writer', route: { kind: 'implementation', harness: 'codex', reason: 'assignment' } };
  const review: WorkTask = { ...task, id: 'peer_writer', kind: 'review', reviewFor: 'writer', dependsOn: ['writer'] };
  work.tasks.push(author, review);
  task.kind = 'verification'; task.serializedAfter = ['writer'];
  const history = [...pair('codex', 500), ...pair('pi', 5000), ...pair('claude', 1500)];
  const independent = choose(history);
  assert.equal(independent.harness, 'claude'); assert.equal(independent.reason, 'independent');
  assert.equal(independent.selection?.by, 'latency');
  assert.deepEqual(independent.selection?.candidates.map(item => item.harness), ['pi', 'claude']);
  work.tasks.push({ ...author, id: 'fix', kind: 'repair', route: { kind: 'repair', harness: 'claude', reason: 'author' } });
  task.kind = 'delivery'; assert.equal(choose(history).harness, 'pi');
  task.route = independent;
  assert.deepEqual(choose(history), { kind: 'verification', harness: 'claude', reason: 'resume' });
  assert.throws(() => choose(history, ['pi']), { code: 'work_engine_unavailable' });
  delete task.route; task.harness = 'codex'; assert.equal(choose(history).reason, 'assignment');
  delete task.harness; work.preferences.preferredHarness = 'pi'; assert.equal(choose(history).harness, 'pi');
  delete work.preferences.preferredHarness; delete work.preferences.routing;
  assert.deepEqual(choose(history), { kind: 'delivery', harness: 'codex', reason: 'default' });
});
