import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createSandbox, removeSandbox, loadRuntime } from './test-harness-resume.mjs';

const usage = 'npm run test:workspace-live -- --live --writer claude --reviewer codex [--claude-safe-user] [--independent-delivery]';
const help = [
  'No arguments or --help: no discovery, model prompts, listeners or file changes.',
  '--fixture: exercise the same isolated workspace with scripted replies, never a live pass.',
  '--fixture --direct-delivery: one scoped implementation, exact file and SQLite checks, no extra delivery session.',
  '--live: select distinct installed engines (writer: claude or pi; reviewer: codex, claude or pi).',
  '--claude-safe-user: opt in to Claude user login settings in safe mode (stdio approvals, no shell or MCP).',
  '--independent-delivery: two sessions, implementation then independently routed final verification, no separate review.',
  'At most three fresh CLI sessions using existing local authentication. Provider charges and native history may apply.',
  'Uses a disposable Git project, loopback Server, real Runner and fixed SQLite checks. No arbitrary command approvals.',
  'promptBytes measures the UTF-8 input sent to the adapter, not provider tokens. contextBytes is its saved workspace JSON subset.',
  'Token counts include cache reads/writes once. USD values are CLI estimates, not invoices. Null means unreported.',
];
const sha = value => createHash('sha256').update(value).digest('hex');
const initial = 'SELECT region, count(*) AS paid_orders, sum(amount_cents) AS paid_cents FROM orders GROUP BY region;\n';
const schema = 'CREATE TABLE orders(region TEXT NOT NULL, status TEXT NOT NULL, amount_cents INTEGER NOT NULL);';
const instructions = `Fix report.sql. The SQLite schema is ${schema} Use a single SELECT from orders, no comments, subqueries or joins.
Count only rows with status = 'paid', including zero-value orders. Return region, COUNT(*) AS paid_orders and SUM(amount_cents) AS paid_cents.
Exclude regions without paid orders. Group by region and sort by region ascending. Use integer cents; no rounding.
Use only Read and Write/Edit for report.sql, never run a shell, delegate, access other files or send messages.
The Runner executes verifyTotals after you return the report. For implementation and delivery, include report.sql as a text/plain artifact and command evidence with conditionIds ["totals"] and command {"executable":"verifyTotals","args":[]}.
For the read-only reviewer instead use file evidence {"id":"source","conditionIds":[],"summary":"SQL inspection","path":"report.sql"} and a review verdict. Do not request command evidence on review.`;

// Executed by the fixed Runner alias, never loaded from the model's checkout.
// Allow only one small SELECT, one table and two aggregates. Inputs and expected
// results live outside the worktree. No model-generated JS or shell is run.
export function checkReport(sql, db, constants) {
  if (typeof sql !== 'string' || sql.length > 1024 || !/^\s*select\s+[a-z0-9_'*(),.=\s]+;?\s*$/i.test(sql)
    || (sql.match(/\bselect\b/gi) ?? []).length !== 1 || (sql.match(/\bfrom\b/gi) ?? []).length !== 1
    || !/\bfrom\s+orders\s+(?:where|group)\b/i.test(sql) || /\b(?:join|with|union)\b/i.test(sql)) {
    throw new Error('unsupported_sql');
  }
  const cases = [
    [[], []],
    [[['West', 'paid', 259], ['North', 'cancelled', 315], ['West', 'refunded', 123], ['East', 'paid', 0], ['West', 'paid', 1]],
      [['East', 1, 0], ['West', 2, 260]]],
    [[['B', 'paid', 12], ['A', 'refunded', 12], ['B', 'paid', 12], ['C', 'paid', 1001]], [['B', 2, 24], ['C', 1, 1001]]],
    [[['A', 'cancelled', 500], ['B', 'refunded', 50]], []],
  ];
  const { SQLITE_OK, SQLITE_DENY, SQLITE_READ, SQLITE_SELECT, SQLITE_FUNCTION } = constants;
  for (const [rows, expected] of cases) {
    db.setAuthorizer(null);
    db.exec('DELETE FROM orders');
    for (const row of rows) db.prepare('INSERT INTO orders VALUES (?, ?, ?)').run(...row);
    db.setAuthorizer((action, table, name) =>
      action === SQLITE_SELECT || action === SQLITE_READ && table === 'orders'
      || action === SQLITE_FUNCTION && ['sum', 'count'].includes(name) ? SQLITE_OK : SQLITE_DENY);
    const statement = db.prepare(sql);
    if (statement.columns().map(item => item.name).join(',') !== 'region,paid_orders,paid_cents') throw new Error('wrong_columns');
    statement.setReturnArrays(true);
    if (JSON.stringify(statement.all()) !== JSON.stringify(expected)) throw new Error('wrong_result');
  }
  return cases.length;
}
const checkProgram = `
  const { DatabaseSync, constants } = require('node:sqlite');
  const fs = require('node:fs');
  const db = new DatabaseSync(':memory:', {allowExtension:false});
  db.exec(${JSON.stringify(schema)});
  const stat = fs.lstatSync('report.sql');
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024) process.exit(1);
  const sql = fs.readFileSync('report.sql','utf8');
  try {
    const count = (${checkReport.toString()})(sql, db, constants);
    console.log('passed:' + count + ':' + require('node:crypto').createHash('sha256').update(sql).digest('hex'));
  } catch { process.exitCode = 1; }
  db.close();`;

export function parseOptions(args) {
  if (!args.length || args.includes('--help')) return { mode: 'idle' };
  if (args.length === 2 && args[0] === '--fixture' && args[1] === '--direct-delivery') return { mode: 'fixture', writer: 'claude', direct: true };
  const independent = args.includes('--independent-delivery');
  if (args[0] === '--fixture' && (args.length === 1 || args.length === 2 && independent)) return { mode: 'fixture', writer: 'claude', reviewer: 'codex', independent };
  const [flag, writerFlag, writer, reviewerFlag, reviewer] = args;
  const safeUser = args.includes('--claude-safe-user') && [writer, reviewer].includes('claude');
  if (args.length !== 5 + Number(safeUser) + Number(independent) || flag !== '--live' || writerFlag !== '--writer' || reviewerFlag !== '--reviewer'
    || !['claude', 'pi'].includes(writer) || !['claude', 'codex', 'pi'].includes(reviewer) || writer === reviewer) return { mode: 'invalid' };
  return { mode: 'live', writer, reviewer, safeUser, independent };
}

export function usageTotals(turns) {
  const sum = key => turns.length && turns.every(turn => Number.isFinite(turn.usage?.[key]))
    ? turns.reduce((total, turn) => total + turn.usage[key], 0) : null;
  return { inputTokens: sum('inputTokens'), outputTokens: sum('outputTokens'), estimatedUsd: sum('estimatedUsd'),
    sessionsWithUsage: turns.filter(turn => turn.usage).length };
}

async function simulatedTurn(turn, ctx) {
  const file = path.join(turn.worktreePath, 'report.sql');
  if (ctx.task.kind === 'implementation') {
    const content = "SELECT region, COUNT(*) AS paid_orders, SUM(amount_cents) AS paid_cents FROM orders WHERE status='paid' GROUP BY region ORDER BY region;\n";
    if (await turn.onApprovalGate('Write', { file_path: file, content }) !== 'allow') throw new Error('fixture_write_denied');
    await writeFile(file, content);
  }
  const review = ctx.task.kind === 'review';
  const finalText = JSON.stringify({ homeagentWork: { workId: ctx.workId, revision: ctx.revision, taskId: ctx.taskId,
    status: 'completed', summary: 'Fixture', artifacts: [{ path: 'report.sql', title: 'Query', mediaType: 'text/plain' }],
    ...(review ? { review: { verdict: 'pass' } } : {}),
    evidence: [{ id: 'check', summary: 'Fixture', conditionIds: ctx.task.conditionIds.filter(id => id !== 'file'),
      ...(review ? { path: 'report.sql' } : { command: { executable: 'verifyTotals', args: [] } }) },
      ...(ctx.task.conditionIds.includes('file') ? [{ id: 'file', summary: 'Query file', conditionIds: ['file'], path: 'report.sql' }] : [])],
  } });
  return { vendorSessionId: randomUUID(), finalText, deferred: false };
}

function diagnostic(error) {
  const text = error instanceof Error ? error.message : String(error ?? '');
  if (/timed out|timeout|time limit/i.test(text)) return 'timeout';
  if (/work report|homeagentWork|structured|invalid_type|unrecognized_keys/i.test(text)) return 'invalid_report';
  if (/unavailable|not installed|not available/i.test(text)) return 'unavailable';
  if (/MCP configuration|Harness RPC|permission extension|handshake/i.test(text)) return 'cli_protocol';
  if (/verification|evidence|acceptance condition/i.test(text)) return 'verification_failed';
  if (/outside the planned|denied|forbidden/i.test(text)) return 'policy_denied';
  if (/adapter|Harness exited|turn error|turn failed|error result/i.test(text)) return 'adapter_error';
  return 'local_error';
}

/** Real-profile transport check. Never send turn/start, log registrations or
 * load the project being developed by the operator. */
export async function checkCodexBridge(rt, info, directory, signal) {
  const { codexLaunch } = await import('../dist/runner/harnesses/codex-adapter.js');
  const eventId = randomUUID(), sessionId = randomUUID(), scopeKey = 'diagnostic:fixture';
  const bridge = await rt.createLocalIpc({ eventId, sessionId, scopeKey, signal, onAction: async () => ({ ok: false, decision: 'deny' }) });
  let processHandle, passed = false;
  try {
    const options = { eventId, sessionId, scopeKey, harnessInfo: info, worktreePath: directory, ipcPath: bridge.ipcPath, ipcToken: bridge.token,
      bridgeScriptPath: rt.bridgeScriptPath, prompt: 'Not sent', maxTurns: 1, readOnly: true, signal, timeoutMs: 30000, rpcTimeoutMs: 15000,
      onInitSession() {}, onProgress() {}, onApprovalGate: async () => 'deny', wasDeferredRef: { deferred: false } };
    const launch = await codexLaunch(options);
    const inventory = JSON.parse(await rt.queryHarness(rt.toSpawnSpec(info), [...launch.args.slice(0, 2), 'mcp', 'list', '--json'],
      { cwd: directory, env: launch.env, timeoutMs: 10000, signal }));
    const active = inventory.filter(item => item.enabled !== false);
    if (active.length !== 1 || active[0].name !== 'ha_bridge' || active[0].transport?.command !== process.execPath) return false;
    processHandle = new rt.HarnessProcess(rt.toSpawnSpec(info), launch.args, options, launch.env);
    await processHandle.request('codex', 'initialize', {
      clientInfo: { name: 'homeagent_check', version: '2.0.0' },
      capabilities: { experimentalApi: true, requiredHumanApproval: true, requestAttestation: false },
    });
    processHandle.send({ method: 'initialized', params: {} });
    const started = await processHandle.request('codex', 'thread/start', {
      cwd: directory, approvalPolicy: 'untrusted', approvalsReviewer: 'user', sandbox: 'read-only', ephemeral: true,
    });
    const status = await processHandle.request('codex', 'mcpServerStatus/list', { threadId: started.thread.id });
    const enabled = status.data.filter(item => item.runtimeStatus !== 'disabled');
    passed = enabled.length === 1 && enabled[0].name === 'ha_bridge' && enabled[0].runtimeStatus === 'connected';
    processHandle.markComplete();
    return passed;
  } finally {
    try { await processHandle?.close(passed, false); } finally { await bridge.close(); }
  }
}

async function execute(options, report, sandbox, signal) {
  const { directory } = sandbox;
  const [rt, { createHomeServer }, { loadRuntimeConfig }, { hash }, { Agent }, { runnerConfigSchema, projectConfigSchema }, { leadingJsonObject }] = await Promise.all([
    loadRuntime('dist'), import('../dist/server/app.js'), import('../dist/runtime/config.js'), import('../dist/server/store.js'),
    import('../dist/runner/agent.js'), import('../dist/runner/config.js'), import('../dist/runner/harnesses/types.js'),
  ]);
  report.stage = 'discover';
  const harnesses = [];
  const stages = options.direct ? ['implementation'] : options.independent ? ['implementation', 'delivery'] : ['implementation', 'review', 'delivery'];
  for (const kind of [options.writer, options.reviewer].filter(Boolean)) {
    const info = options.mode === 'live' ? await rt.resolveInstalledHarness(kind, { cwd: directory, timeoutMs: 8000 })
      : { kind, executablePath: process.execPath, version: 'fixture' };
    if (!info) { report.failure = `unavailable_${kind}`; return; }
    harnesses.push(info);
    if (options.mode === 'live' && kind === 'codex') {
      report.stage = 'codex_preflight';
      report.codexBridgeIsolated = await checkCodexBridge(rt, info, directory, signal);
      if (!report.codexBridgeIsolated) { report.failure = 'cli_protocol'; return; }
    }
  }
  report.stage = 'seed';
  const root = path.join(directory, 'project'), stateDir = path.join(directory, 'state'), db = path.join(directory, 'server.sqlite');
  await mkdir(root); await mkdir(stateDir);
  const git = async args => (await rt.queryHarness({ command: 'git', prefixArgs: rt.localGitArgs([]) }, args,
    { env: rt.localGitEnvironment(), cwd: root, timeoutMs: 15000, maxBytes: 32768, signal })).trim();
  await git(['init', '--template=', '-b', 'main']);
  await writeFile(path.join(root, 'report.sql'), initial);
  await writeFile(path.join(root, '.gitignore'), '.homeagent/\n');
  await git(['add', 'report.sql', '.gitignore']);
  await git(['-c', 'user.name=HomeAgent Probe', '-c', 'user.email=probe@example.invalid', 'commit', '--no-verify', '--no-gpg-sign', '-m', 'Synthetic order report']);
  const original = await git(['rev-parse', 'HEAD']);
  const project = projectConfigSchema.parse({ id: 'probe', name: 'Order totals', root, allowGitWrite: true, commands: [],
    commandAliases: { verifyTotals: { executable: process.execPath, args: ['--no-warnings', '--input-type=commonjs', '-e', checkProgram] } } });
  const runtime = loadRuntimeConfig({ HOMEAGENT_RUNTIME_ENABLED: 'true', HOMEAGENT_SAFE_TEST_ALIASES: 'verifyTotals',
    HOMEAGENT_MAX_TURNS_PER_RUN: '6', HOMEAGENT_RUN_TIMEOUT_MS: '240000', HOMEAGENT_MAX_RUNS_PER_HOUR: '3' }, db);
  const secret = () => randomBytes(32).toString('hex');
  const relay = createHomeServer({ host: '127.0.0.1', port: 0, publicUrl: 'http://127.0.0.1', db,
    password: secret(), sessionSecret: secret(), trustProxyHops: 0, retentionDays: 1, runtime });
  let agent;
  const deviceId = randomUUID(), token = secret(), scopeKey = `${deviceId}:probe`;
  try {
    report.stage = 'pair';
    await relay.listen();
    const server = `http://127.0.0.1:${relay.server.address().port}`;
    relay.store.put('devices', deviceId, { id: deviceId, name: 'Disposable workspace', tokenHash: hash(token), revoked: false, paused: false,
      projects: [], platform: process.platform, lastSeen: 0, created: Date.now(), permanentProjects: [project],
      permissions: { revision: 0, projects: [project], expiresAt: null, fallbackProjects: [project] } });
    const now = Date.now();
    relay.runtime.store.upsertScope({ scopeKey, deviceId, projectId: project.id, enabled: true, allowWrites: true, allowGit: true,
      allowExecution: true, worktreeOnly: true, createdAt: now, updatedAt: now, rootHash: hash(root), permissionRevision: 0 });
    // The probe never approves a generic command, sends notifications, starts
    // another task or replays a tool. Only the production file/check gates apply.
    relay.hub.onHarnessBridge = async () => {
      report.deniedBridgeRequests++;
      return { ok: false, decision: 'deny', message: 'This action is outside the acceptance fixture.' };
    };
    const timings = new Map();
    const onWorkspaceTiming = (eventId, phase, ms) => {
      if (!timings.has(eventId)) timings.set(eventId, {});
      const phases = timings.get(eventId);
      phases[phase] = (phases[phase] ?? 0) + Math.round(ms);
      if (phase === 'fingerprint') phases.scans = (phases.scans ?? 0) + 1;
    };
    const runTurn = async turn => {
      signal.throwIfAborted();
      const ctx = leadingJsonObject(turn.prompt.split('Saved authorized work context:\n')[1] ?? '');
      const stage = ctx?.task?.kind;
      const relative = path.relative(stateDir, await realpath(turn.worktreePath));
      if (!stage || stage !== stages[report.turns.length] || turn.vendorSessionId
        || turn.harnessInfo.kind !== (stage === 'review' || options.independent && stage === 'delivery' ? options.reviewer : options.writer)
        || turn.readOnly !== (stage === 'review') || turn.nativeFullAccess
        || !relative || path.isAbsolute(relative) || relative.split(path.sep).includes('..')) {
        throw new Error('Unexpected live assignment');
      }
      const entry = { stage, engine: turn.harnessInfo.kind, status: 'started', model: null, usage: null, toolEvents: 0, timing: timings.get(turn.eventId),
        promptBytes: Buffer.byteLength(turn.prompt), contextBytes: Buffer.byteLength(JSON.stringify(ctx)) };
      report.turns.push(entry);
      const start = performance.now();
      try {
        const result = options.mode === 'fixture' ? await simulatedTurn(turn, ctx) : await rt.runHarnessTurn({
          ...turn, timeoutMs: Math.min(turn.timeoutMs, 120000),
          onModel: value => { if (/^[\w./:@-]{1,128}$/.test(value)) entry.model = value; turn.onModel?.(value); },
          onUsage: snapshot => { entry.usage = snapshot; turn.onUsage?.(snapshot); },
          onFailureCategory: category => { entry.failure = category; turn.onFailureCategory?.(category); },
          onProgress: text => { entry.toolEvents++; turn.onProgress(text); },
        });
        entry.status = result.deferred ? 'deferred' : 'returned';
        return result;
      } catch (error) { entry.status = 'failed'; entry.failure ??= diagnostic(error); throw error; }
      finally { entry.durationMs = Math.round(performance.now() - start); }
    };
    agent = new Agent({ ...runnerConfigSchema.parse({ name: 'Probe', server, stateDir }), projects: [] },
      { server, deviceId, token }, () => {}, () => {}, undefined, { harnesses, runTurn, onWorkspaceTiming });
    agent.start();
    const deadline = Date.now() + 30000;
    while (!harnesses.every(item => relay.hub.localHarnessInfo(deviceId, true)?.harnesses.includes(item.kind))) {
      if (Date.now() >= deadline) throw new Error('Runner timed out');
      await delay(100, undefined, { signal });
    }
    report.stage = 'execute';
    const start = performance.now();
    const conditions = [{ id: 'totals', text: 'verifyTotals passes all independent cases', command: { executable: 'verifyTotals', args: [] } }];
    if (options.direct) conditions.push({ id: 'file', text: 'Query file', verification: 'artifact', artifactPath: 'report.sql' });
    const { work: initialWork } = relay.runtime.workspaces.create({ scopeKey, requestKey: randomUUID(), title: 'Correct paid order totals',
      goal: 'Deliver a correct, reusable SQLite report.sql for paid orders.',
      plan: options.independent ? `${instructions}\nThe delivery agent must preserve the submitted report.sql byte-for-byte, verify it using the Runner alias and return the same file. No shell is needed.` : instructions,
      preferences: { allowedHarnesses: harnesses.map(item => item.kind), ...(options.independent ? { routing: 'adaptive' } : { preferredHarness: options.writer }),
        maxConcurrentTasks: 1, maxRuns: stages.length, maxWallTimeMs: 720000, automation: { allowFileWrites: true, allowDeclaredChecks: true } },
      acceptanceConditions: conditions, ...(options.direct ? { directDelivery: true } : {}),
      tasks: [{ id: 'query', title: 'Fix the query', instructions: 'Edit report.sql only. Use the exact evidence contract in the saved plan.',
        harness: options.writer, ...(stages.includes('review') ? { reviewHarness: options.reviewer } : {}), writePaths: ['report.sql'], conditionIds: conditions.map(item => item.id) }],
    });
    const store = relay.runtime.workspaces.store;
    let work;
    do {
      await delay(200, undefined, { signal });
      work = store.require(initialWork.id);
      if (performance.now() - start > 725000) throw new Error('Workspace timed out');
    } while (['accepted', 'running'].includes(work.status));
    report.elapsedMs = Math.round(performance.now() - start);
    const runs = store.runs(work.id).reverse();
    for (const [index, turn] of report.turns.entries()) {
      const run = runs[index];
      if (run?.startedAt && run.finishedAt) turn.workspaceRunMs = run.finishedAt - run.startedAt;
      if (run?.verified !== undefined) turn.verified = run.verified;
    }
    report.workspaceStatus = work.status;
    report.runCount = work.usage.runs;
    report.humanInterventions = work.decisions.length + relay.runtime.store.listDeferred(scopeKey).length;
    report.stage = 'inspect';
    const source = work.tasks.find(item => item.id === 'query');
    const review = work.tasks.find(item => item.reviewFor === 'query');
    const artifact = work.artifacts.find(item => item.published && item.path === 'report.sql' && item.taskId === work.delivery?.taskId);
    const result = artifact && Buffer.from(store.artifact(work.id, artifact.id).contentBase64, 'base64');
    const checked = (taskId, runId, treeOid, digest) => work.evidence.some(item => item.taskId === taskId && item.runId === runId
      && item.treeOid === treeOid && item.conditionIds.includes('totals') && item.passed && item.command?.executable === 'verifyTotals'
      && item.command.output.includes(`passed:4:${digest}`));
    const submitted = work.artifacts.find(item => item.taskId === 'query' && item.path === 'report.sql');
    report.checks = {
      metrics: runs.length === report.turns.length && report.turns.length > 0 && report.turns.every((turn, index) => {
        const run = runs[index], metrics = run?.metrics;
        return run?.route?.harness === turn.engine && metrics?.kind === 'adapter' && metrics.promptBytes === turn.promptBytes
          && Number.isSafeInteger(metrics.adapterMs) && metrics.adapterMs >= 0
          && metrics.usage?.inputTokens === turn.usage?.inputTokens && metrics.usage?.outputTokens === turn.usage?.outputTokens;
      }),
      primaryUnchanged: await git(['rev-parse', 'HEAD']) === original && await git(['status', '--porcelain']) === ''
        && await readFile(path.join(root, 'report.sql'), 'utf8') === initial,
      implementation: !!submitted && source?.status === 'verified' && checked('query', source.runId, work.outputs?.query?.treeOid, submitted.sha256),
      reviewer: !options.independent && !!review && review.handoff?.review?.verdict === 'pass' && review.route?.harness === options.reviewer
        && work.outputs?.[review.id]?.treeOid === work.outputs?.query?.treeOid
        && work.evidence.some(item => item.runId === review.runId && item.passed && item.path === 'report.sql' && item.sha256 === submitted?.sha256),
      published: !!result && work.status === 'completed' && sha(result) === artifact.sha256 && artifact.sha256 === submitted?.sha256
        && checked(work.delivery.taskId, work.delivery.runId, work.published.treeOid, artifact.sha256)
        && (await git(['show', `${work.published.commitOid}:report.sql`])) === result.toString().trim(),
    };
    if (options.direct) {
      delete report.checks.reviewer;
      report.checks.directDelivery = work.delivery?.direct === true && work.delivery.taskId === 'query' && work.usage.runs === 1
        && report.checks.published && work.evidence.some(item => item.runId === work.delivery.runId && item.treeOid === work.published.treeOid
          && item.kind === 'file' && item.conditionIds.includes('file') && item.passed && item.path === 'report.sql' && item.sha256 === artifact.sha256);
    } else if (options.independent) {
      delete report.checks.reviewer;
      const route = work.tasks.find(item => item.kind === 'delivery')?.route;
      report.checks.independentDelivery = route?.harness === options.reviewer && route.reason === 'independent'
        && report.checks.published && work.published.treeOid === work.outputs?.query?.treeOid;
    }
    if (report.checks.published) report.artifactSha256 = artifact.sha256;
    report.firstPass = Object.values(report.checks).every(Boolean) && report.turns.length === stages.length && !report.humanInterventions
      && report.turns.every(item => item.status === 'returned');
    if (!report.firstPass) {
      const failed = work.tasks.find(item => item.lastFailure);
      report.failure = report.turns.find(item => item.failure)?.failure ?? (failed ? diagnostic(failed.lastFailure) : 'incomplete_delivery');
    }
  } finally {
    try { await agent?.close(); } finally { await relay.close(); }
  }
}

export async function main(args) {
  const options = parseOptions(args);
  if (['idle', 'invalid'].includes(options.mode)) return { exitCode: options.mode === 'idle' ? 0 : 2,
    report: { status: options.mode, live: false, modelPromptsSent: 0, usage, help } };
  const report = { mode: options.mode, scenario: options.direct ? 'direct_delivery' : options.independent ? 'independent_delivery' : 'explicit_review',
    claudeSafeUser: !!options.safeUser, startedAt: new Date().toISOString(), firstPass: false, liveVerified: false,
    turns: [], deniedBridgeRequests: 0, cleanedUp: false };
  const controller = new AbortController(), stop = () => controller.abort();
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  let sandbox;
  try {
    sandbox = await createSandbox();
    await execute(options, report, sandbox, controller.signal);
  } catch (error) {
    report.failure = controller.signal.aborted ? 'interrupted' : diagnostic(error);
  } finally {
    process.off('SIGINT', stop); process.off('SIGTERM', stop);
    if (sandbox) {
      try { await removeSandbox(sandbox); report.cleanedUp = true; }
      catch { report.failure = 'cleanup_failed'; }
    }
  }
  report.usage = usageTotals(report.turns);
  report.promptBytes = report.turns.reduce((total, turn) => total + turn.promptBytes, 0);
  const passed = report.firstPass && !report.failure && report.cleanedUp;
  report.liveVerified = options.mode === 'live' && passed;
  report.status = passed ? 'pass' : 'fail';
  return { exitCode: passed ? 0 : 1, report };
}

if (process.argv[1] && path.relative(fileURLToPath(import.meta.url), path.resolve(process.argv[1])) === '') {
  // Do not give a probe's subprocesses unrelated workspace credentials.
  for (const key of Object.keys(process.env)) if (/^(HOMEAGENT_|HA_)/i.test(key)) delete process.env[key];
  if (parseOptions(process.argv.slice(2)).safeUser) process.env.HOMEAGENT_RUNNER_CLAUDE_SAFE_USER_SETTINGS = '1';
  const { exitCode, report } = await main(process.argv.slice(2));
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.exitCode = exitCode;
}
