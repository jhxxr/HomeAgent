import { lstat, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { HarnessProcess, deferred, queryHarness } from './harness-process.js';
import { toSpawnSpec } from './resolve-cli.js';
import { failureCategory, usageSnapshot } from './turn-usage.js';
import { BRIDGE_TOOL_NAMES, boundedText, harnessEnvironment, harnessModel, record, sessionId, validateTurn, type HarnessTurnOptions, type HarnessTurnResult } from './types.js';

const COMMAND_APPROVAL = 'item/commandExecution/requestApproval';
const FILE_APPROVAL = 'item/fileChange/requestApproval';
const FILE_PATCH_UPDATED = 'item/fileChange/patchUpdated';
const TOOL_ITEMS = new Set(['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'collabAgentToolCall', 'webSearch']);
const MAX_APPROVAL_SNAPSHOT_BYTES = 512 * 1024;

interface ItemSnapshot {
  threadId: string;
  turnId: string;
  item: Record<string, unknown>;
}

function snapshotKey(threadId: string, turnId: string, itemId: string): string {
  return `${threadId}\0${turnId}\0${itemId}`;
}

function validChanges(value: unknown): Array<Record<string, unknown>> | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > 128) return undefined;
  let bytes = 0;
  const changes: Array<Record<string, unknown>> = [];
  for (const raw of value) {
    let change: Record<string, unknown>;
    try { change = record(raw); } catch { return undefined; }
    if (typeof change.path !== 'string' || !change.path || Buffer.byteLength(change.path) > 4096 || change.path.includes('\0')) return undefined;
    let kind: Record<string, unknown>;
    try { kind = record(change.kind); } catch { return undefined; }
    if (kind.type === 'add' || kind.type === 'delete') {
      if (Object.keys(kind).some(key => key !== 'type')) return undefined;
    } else if (kind.type === 'update') {
      if (kind.move_path !== undefined && typeof kind.move_path !== 'string' && kind.move_path !== null) return undefined;
      if (typeof kind.move_path === 'string' && (Buffer.byteLength(kind.move_path) > 4096 || kind.move_path.includes('\0'))) return undefined;
      if (Object.keys(kind).some(key => key !== 'type' && key !== 'move_path')) return undefined;
    } else return undefined;
    if (typeof change.diff !== 'string' || Buffer.byteLength(change.diff) > MAX_APPROVAL_SNAPSHOT_BYTES) return undefined;
    bytes += Buffer.byteLength(change.path) + Buffer.byteLength(change.diff);
    if (bytes > MAX_APPROVAL_SNAPSHOT_BYTES) return undefined;
    changes.push({ ...change, kind: kind.type === 'update' ? { ...kind, move_path: kind.move_path ?? null } : { ...kind } });
  }
  return changes;
}

function boundedApprovalArgs(args: Record<string, unknown>): Record<string, unknown> | undefined {
  try {
    const encoded = JSON.stringify(args);
    if (Buffer.byteLength(encoded) > MAX_APPROVAL_SNAPSHOT_BYTES) return undefined;
    return JSON.parse(encoded) as Record<string, unknown>;
  } catch { return undefined; }
}

function validCommand(command: unknown): boolean {
  if (typeof command === 'string') return command.trim().length > 0 && Buffer.byteLength(command) <= 128 * 1024 && !command.includes('\0');
  return Array.isArray(command) && command.length > 0 && command.length <= 256 && command.every(part =>
    typeof part === 'string' && Buffer.byteLength(part) <= 8192 && !part.includes('\0'));
}

function sameJson(left: unknown, right: unknown): boolean {
  try { return JSON.stringify(left) === JSON.stringify(right); } catch { return false; }
}

function approvalSnapshot(item: Record<string, unknown>): Record<string, unknown> {
  const stableItem: Record<string, unknown> = { type: item.type };
  // Keep the exact operation and all parsed paths/commands, but omit lifecycle
  // timestamps, process IDs, status and captured output that vary across runs.
  for (const key of ['command', 'cwd', 'commandActions', 'pluginId', 'scriptPath', 'source', 'changes']) {
    if (item[key] !== undefined) stableItem[key] = item[key];
  }
  // Provider item IDs are top-level approval metadata; leaving one nested in
  // the durable patch/command snapshot would make an identical replay digest
  // differ when Codex regenerates its item IDs.
  return stableItem;
}

function stableApprovalParams(params: Record<string, unknown>): Record<string, unknown> {
  // These provider fields are unique to an attempt, not to the authorized
  // operation; retaining them would prevent exact one-shot replay after resume.
  const { approvalId: _approvalId, startedAtMs: _startedAtMs, ...stable } = params;
  return stable;
}

async function changesStayInsideWorktree(worktreePath: string, changes: Array<Record<string, unknown>>): Promise<boolean> {
  let root: string;
  try { root = await realpath(worktreePath); } catch { return false; }
  for (const change of changes) {
    const paths = [change.path];
    const kind = change.kind as Record<string, unknown>;
    if (typeof kind.move_path === 'string') paths.push(kind.move_path);
    for (const value of paths) {
      if (typeof value !== 'string' || !value) return false;
      const target = resolve(root, value);
      const fromRoot = relative(root, target);
      if (!fromRoot || fromRoot === '..' || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) return false;
      let current = root;
      for (const part of fromRoot.split(sep).filter(Boolean)) {
        current = join(current, part);
        try {
          if ((await lstat(current)).isSymbolicLink()) return false;
          const actual = await realpath(current);
          const resolved = relative(root, actual);
          if (!resolved || resolved === '..' || resolved.startsWith(`..${sep}`) || isAbsolute(resolved)) return false;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
          break;
        }
      }
    }
  }
  return true;
}

async function pathStaysInsideWorktree(worktreePath: string, value: unknown): Promise<boolean> {
  if (typeof value !== 'string' || !value || value.includes('\0')) return false;
  let root: string;
  try { root = await realpath(worktreePath); } catch { return false; }
  const target = resolve(root, value);
  const fromRoot = relative(root, target);
  if (fromRoot === '..' || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) return false;
  if (!fromRoot) return true;
  let current = root;
  for (const part of fromRoot.split(sep).filter(Boolean)) {
    current = join(current, part);
    try {
      if ((await lstat(current)).isSymbolicLink()) return false;
      const actual = await realpath(current);
      const resolved = relative(root, actual);
      if (!resolved || resolved === '..' || resolved.startsWith(`..${sep}`) || isAbsolute(resolved)) return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
      break;
    }
  }
  return true;
}

async function commandActionsStayInsideWorktree(worktreePath: string, value: unknown): Promise<boolean> {
  if (value === undefined || value === null) return true;
  if (!Array.isArray(value) || value.length > 128) return false;
  for (const raw of value) {
    let action: Record<string, unknown>;
    try { action = record(raw); } catch { return false; }
    if (typeof action.command !== 'string' || Buffer.byteLength(action.command) > 128 * 1024 || action.command.includes('\0')) return false;
    if (action.path !== undefined && action.path !== null && !await pathStaysInsideWorktree(worktreePath, action.path)) return false;
  }
  return true;
}

async function grantRootInsideWorktree(worktreePath: string, grantRoot: unknown): Promise<boolean> {
  if (grantRoot === undefined || grantRoot === null) return true;
  if (typeof grantRoot !== 'string' || !grantRoot || grantRoot.includes('\0')) return false;
  try {
    const root = await realpath(worktreePath);
    const target = resolve(root, grantRoot);
    const fromRoot = relative(root, target);
    if (fromRoot === '..' || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) return false;
    const actual = await realpath(target);
    const resolved = relative(root, actual);
    return resolved !== '..' && !resolved.startsWith(`..${sep}`) && !isAbsolute(resolved) && (await stat(actual)).isDirectory();
  } catch { return false; }
}

function tomlString(value: string): string { return JSON.stringify(value); }

export async function codexLaunch(options: HarnessTurnOptions, environment = harnessEnvironment(options)) {
  validateTurn(options, 'codex');
  const env = { ...harnessEnvironment(options), ...environment };
  // Codex merges tables: mcp_servers={ha_bridge=...} does not remove existing
  // registrations. Query metadata without connecting servers, then explicitly
  // disable all existing registrations before the app-server can load a thread.
  let configured: unknown;
  try {
    configured = JSON.parse(await queryHarness(toSpawnSpec(options.harnessInfo), ['mcp', 'list', '--json'], {
      env, cwd: options.worktreePath, signal: options.signal, timeoutMs: Math.min(options.rpcTimeoutMs ?? 10000, 10000),
    }));
  } catch { throw new Error('Cannot safely inspect Codex MCP configuration'); }
  if (!Array.isArray(configured) || configured.length > 256 || configured.some(entry => !entry || typeof entry.name !== 'string' || !entry.name || entry.name.length > 256 || /[\0\r\n]/.test(entry.name))) throw new Error('Invalid Codex MCP configuration inventory');
  // Some registrations are injected by the CLI and are not in the settings
  // file. A bare {enabled=false} then has no transport and prevents startup.
  // Keep the transport kind without copying private URLs, commands or headers.
  const disabled = configured.filter(entry => entry.name !== 'ha_bridge').map(entry => {
    const transport = entry.transport?.type;
    if (transport !== undefined && !['stdio', 'streamable_http'].includes(transport)) throw new Error('Unsupported Codex MCP configuration transport');
    const stub = transport === 'streamable_http' ? ',url="http://127.0.0.1:1/disabled"'
      : transport === 'stdio' ? ',command="homeagent-disabled"' : '';
    return `${tomlString(entry.name)}={enabled=false${stub}}`;
  });
  const bridgeEnv = Object.entries(env).filter(([key]) => key.startsWith('HA_')).map(([key, value]) => `${key}=${tomlString(value!)}`).join(',');
  const bridgeArgs = (options.bridgeArgs ?? [options.bridgeScriptPath]).map(tomlString).join(',');
  // Override the entire MCP map, so only this run's bound local bridge is supplied.
  const mcp = `mcp_servers={${[...disabled, `ha_bridge={command=${tomlString(process.execPath)},args=[${bridgeArgs}],env={${bridgeEnv}},enabled=true,enabled_tools=[${BRIDGE_TOOL_NAMES.map(tomlString).join(',')}]}`].join(',')}}`;
  return { args: ['-c', mcp, 'app-server', '--listen', 'stdio://'], env };
}

export async function runCodexTurn(options: HarnessTurnOptions): Promise<HarnessTurnResult> {
  const { args, env } = await codexLaunch(options);
  const native = options.nativeFullAccess === true;
  const processHandle = new HarnessProcess(toSpawnSpec(options.harnessInfo), args, options, env);
  const done = deferred<void>();
  const itemSnapshots = new Map<string, ItemSnapshot>();
  let threadId = '';
  let turnId = '';
  let finalText = '';
  let modelId: string | undefined;
  let success = false;
  const reportModel = (value: unknown) => {
    const detected = harnessModel(value);
    if (detected && detected !== modelId) { modelId = detected; options.onModel?.(detected); }
  };
  const tools = new Set<string>();
  const messageTexts = new Map<string, string>();
  let finalAnswerId = '';
  const rememberText = (item: Record<string, unknown>) => {
    reportModel(item.model ?? item.modelId ?? item.model_id);
    const id = sessionId(item.id);
    if (typeof item.text !== 'string') throw new Error('Invalid Codex assistant message');
    if (!messageTexts.has(id) && messageTexts.size >= 512) throw new Error('Codex message limit exceeded');
    const text = boundedText(item.text);
    messageTexts.set(id, text);
    if (item.phase === 'final_answer') finalAnswerId = id;
    if (!finalAnswerId || finalAnswerId === id) finalText = text;
  };
  const rememberItem = (params: Record<string, unknown>) => {
    checkTurn(params);
    const item = record(params.item);
    if (item.type !== 'fileChange' && item.type !== 'commandExecution') return;
    const id = sessionId(item.id);
    const itemTurnId = params.turnId === undefined ? turnId : sessionId(params.turnId);
    if (!itemTurnId || !threadId) return;
    let captured = { ...item };
    if (item.type === 'fileChange') {
      const changes = validChanges(item.changes);
      // An item/started event can precede its structured patchUpdated event.
      // Keep a previously received complete patch instead of replacing it with
      // metadata that cannot support an approval decision.
      if (changes) captured.changes = changes;
      else return;
    }
    const key = snapshotKey(threadId, itemTurnId, id);
    if (!itemSnapshots.has(key) && itemSnapshots.size >= 512) throw new Error('Codex item snapshot limit exceeded');
    itemSnapshots.set(key, { threadId, turnId: itemTurnId, item: captured });
  };
  const checkTurn = (params: Record<string, unknown>, eventTurnId: unknown = params.turnId) => {
    if (params.threadId !== threadId) throw new Error('Codex event belongs to a different thread');
    const id = sessionId(eventTurnId);
    if (turnId && turnId !== id) throw new Error('Codex event belongs to a different turn');
    turnId = id;
  };
  processHandle.onMessage(message => {
    if (typeof message.method !== 'string') return;
    const method = message.method;
    if (method === COMMAND_APPROVAL || method === FILE_APPROVAL) {
      const requestId = message.id;
      if (typeof requestId !== 'number' && typeof requestId !== 'string') throw new Error('Invalid Codex approval request ID');
      const params = record(message.params);
      checkTurn(params);
      if (native) {
        // Native policy should never ask. Refuse unexpected callbacks rather
        // than converting this turn into an implicit approval grant.
        processHandle.send({ id: requestId, result: { decision: 'decline' } });
        return;
      }
      return (async () => {
        const approvalThreadId = sessionId(params.threadId);
        const approvalTurnId = sessionId(params.turnId);
        const itemId = sessionId(params.itemId);
        const snapshot = itemSnapshots.get(snapshotKey(approvalThreadId, approvalTurnId, itemId));
        const stableParams = stableApprovalParams(params);
        let approvalArgs: Record<string, unknown> | undefined;
        if (method === FILE_APPROVAL) {
          // The approval request intentionally contains no patch. Correlate by
          // all three provider IDs and refuse to invent approval context from
          // reason/grantRoot when the exact per-item paths and diffs are absent.
          const capturedChanges = snapshot?.item.type === 'fileChange' ? validChanges(snapshot.item.changes) : undefined;
          const requestedChanges = validChanges(params.changes);
          const changes = capturedChanges && requestedChanges
            ? sameJson(capturedChanges, requestedChanges) ? capturedChanges : undefined
            : capturedChanges ?? requestedChanges;
          if (changes && await changesStayInsideWorktree(options.worktreePath, changes)
            && await grantRootInsideWorktree(options.worktreePath, params.grantRoot)) approvalArgs = boundedApprovalArgs({
            ...stableParams,
            ...(changes.length === 1 ? { path: changes[0]!.path } : {}),
            changes,
            paths: changes.map(change => change.path),
            patchSnapshot: {
              item: approvalSnapshot(snapshot?.item.type === 'fileChange' ? snapshot.item : { id: itemId, type: 'fileChange', changes }),
              changes,
            },
          });
        } else {
          const capturedCommand = snapshot?.item.type === 'commandExecution' ? snapshot.item.command : undefined;
          const commandItem = snapshot?.item.type === 'commandExecution' ? snapshot.item : undefined;
          const requestCommand = params.command ?? undefined;
          const requestCwd = params.cwd ?? undefined;
          const requestActions = params.commandActions ?? undefined;
          if ((requestCommand !== undefined && capturedCommand !== undefined && !sameJson(requestCommand, capturedCommand))
            || (requestCwd !== undefined && commandItem?.cwd !== undefined && !sameJson(requestCwd, commandItem.cwd))
            || (requestActions !== undefined && commandItem?.commandActions !== undefined && !sameJson(requestActions, commandItem.commandActions))) {
            approvalArgs = undefined;
          } else {
            const command = requestCommand ?? capturedCommand;
            const cwd = requestCwd ?? commandItem?.cwd ?? options.worktreePath;
            const commandActions = requestActions ?? commandItem?.commandActions;
            if (validCommand(command) && typeof cwd === 'string' && await pathStaysInsideWorktree(options.worktreePath, cwd)
              && await commandActionsStayInsideWorktree(options.worktreePath, commandActions)) {
              approvalArgs = boundedApprovalArgs({
                ...stableParams,
                command,
                cwd,
                ...(commandActions === undefined ? {} : { commandActions }),
                ...(commandItem ? { commandSnapshot: approvalSnapshot(commandItem) } : {}),
              });
            }
          }
        }
        const decision = options.readOnly || !approvalArgs ? 'deny' : await processHandle.race(options.onApprovalGate(method, approvalArgs));
        if (!['allow', 'deny', 'defer'].includes(decision)) throw new Error('Invalid Codex approval decision');
        processHandle.send({ id: requestId, result: { decision: decision === 'allow' ? 'accept' : decision === 'defer' ? 'cancel' : 'decline' } });
        if (decision === 'defer') { options.wasDeferredRef.deferred = true; processHandle.deferredSignal.resolve(); }
      })();
    }
    if (message.id !== undefined) {
      processHandle.send({ id: message.id, error: { code: -32601, message: 'Unsupported HomeAgent server request' } });
      throw new Error(`Unsupported Codex server request: ${boundedText(method, 128)}`);
    }
    if (method === FILE_PATCH_UPDATED) {
      const params = record(message.params);
      checkTurn(params);
      const itemId = sessionId(params.itemId);
      const itemTurnId = sessionId(params.turnId);
      const changes = validChanges(params.changes);
      // Invalid/incomplete snapshots remain unavailable; a later approval is
      // explicitly declined unless a complete update arrives for this item.
      if (changes) {
        const key = snapshotKey(threadId, itemTurnId, itemId);
        if (!itemSnapshots.has(key) && itemSnapshots.size >= 512) throw new Error('Codex item snapshot limit exceeded');
        itemSnapshots.set(key, { threadId, turnId: itemTurnId, item: { id: itemId, type: 'fileChange', changes } });
      } else itemSnapshots.delete(snapshotKey(threadId, itemTurnId, itemId));
      return;
    }
    if (method === 'thread/tokenUsage/updated' && options.onUsage && !options.vendorSessionId) {
      // Totals on a resumed thread include earlier turns. A last-request
      // counter is not a whole turn either, so omit both for resumes.
      const params = message.params as { threadId?: string; turnId?: string; tokenUsage?: { total?: unknown } } | undefined;
      if (!threadId || params?.threadId !== threadId || !turnId || params.turnId !== turnId) return;
      const usage = usageSnapshot('codex', params.tokenUsage?.total);
      if (usage) options.onUsage(usage);
      return;
    }
    if (method === 'error') {
      const params = record(message.params);
      checkTurn(params);
      if (params.willRetry !== true) {
        options.onFailureCategory?.(failureCategory((params.error as { message?: unknown })?.message));
        throw new Error('Codex reported a turn error');
      }
      return;
    }
    if (!['item/started', 'item/completed', 'item/agentMessage/delta', 'turn/started', 'turn/completed'].includes(method)) return;
    const params = record(message.params);
    if (method === 'turn/started' || method === 'turn/completed') reportModel(record(params.turn).model ?? params.model);
    else reportModel(params.model);
    // Turn lifecycle notifications carry the ID in turn.id, unlike item events.
    checkTurn(params, method === 'turn/started' || method === 'turn/completed' ? record(params.turn).id : params.turnId);
    if (method === 'item/agentMessage/delta') {
      if (typeof params.delta !== 'string') throw new Error('Invalid Codex text delta');
      const id = sessionId(params.itemId);
      rememberText({ id, text: (messageTexts.get(id) ?? '') + params.delta });
    } else if (method === 'item/started' || method === 'item/completed') {
      const item = record(params.item);
      rememberItem(params);
      if (method === 'item/started' && typeof item.type === 'string' && TOOL_ITEMS.has(item.type)) {
        tools.add(sessionId(item.id));
        if (tools.size > options.maxTurns) {
          options.onFailureCategory?.('turn_limit');
          throw new Error('Codex exceeded the tool turn limit');
        }
        options.onProgress(boundedText(`调用工具: ${item.type}`, 2048));
      }
      if (method === 'item/completed' && item.type === 'agentMessage') {
        rememberText(item);
      }
    } else if (method === 'turn/completed') {
      const turn = record(params.turn);
      if (turn.status !== 'completed' || turn.error) {
        options.onFailureCategory?.(failureCategory((turn.error as { message?: unknown })?.message));
        throw new Error('Codex turn failed or was interrupted');
      }
      if (turn.items !== undefined) {
        if (!Array.isArray(turn.items)) throw new Error('Invalid Codex completed turn items');
        for (const raw of turn.items) {
          const item = record(raw);
          if (item.type === 'agentMessage') rememberText(item);
        }
      }
      processHandle.markComplete(); done.resolve();
    }
  });
  try {
    await processHandle.request('codex', 'initialize', {
      clientInfo: { name: 'homeagent_runner', title: 'HomeAgent Runner', version: '2.0.0' },
      capabilities: { experimentalApi: true, requiredHumanApproval: true, requestAttestation: false },
    });
    processHandle.send({ method: 'initialized', params: {} });
    const approvalPolicy = native ? 'never' : 'untrusted';
    // Always override both resume and turn policy, including after a native turn.
    // Protected writable turns still require approval to escape read-only.
    const policy = { cwd: options.worktreePath, approvalPolicy, approvalsReviewer: 'user', sandbox: native ? 'danger-full-access' : 'read-only' };
    const threadResult = await processHandle.request('codex', options.vendorSessionId ? 'thread/resume' : 'thread/start', {
      ...policy, ...(options.vendorSessionId ? { threadId: options.vendorSessionId, excludeTurns: true } : { ephemeral: false }),
    });
    const thread = record(threadResult.thread);
    reportModel(thread.model ?? thread.modelId ?? thread.model_id ?? threadResult.model);
    threadId = sessionId(thread.id);
    if (options.vendorSessionId && threadId !== options.vendorSessionId) throw new Error('Codex resumed a different thread');
    options.onInitSession(threadId);
    const turn = await processHandle.race(Promise.race([
      processHandle.request('codex', 'turn/start', {
        threadId, cwd: options.worktreePath, input: [{ type: 'text', text: options.prompt, text_elements: [] }],
        approvalPolicy, approvalsReviewer: 'user', sandboxPolicy: native ? { type: 'dangerFullAccess' } : { type: 'readOnly', networkAccess: false },
      }),
      processHandle.deferredSignal.promise.then(() => null),
    ]));
    if (turn) {
      const responseTurn = record(turn.turn);
      const id = sessionId(responseTurn.id);
      reportModel(responseTurn.model ?? responseTurn.modelId ?? responseTurn.model_id);
      if (turnId && turnId !== id) throw new Error('Codex returned an unexpected turn');
      turnId = id;
      await processHandle.race(Promise.race([done.promise, processHandle.deferredSignal.promise]));
    }
    success = true;
    return { vendorSessionId: threadId, finalText, deferred: options.wasDeferredRef.deferred, ...(modelId ? { model: modelId } : {}) };
  } finally {
    await processHandle.close(success, options.wasDeferredRef.deferred, (!success || options.wasDeferredRef.deferred) && threadId && turnId
      ? { id: 'ha-interrupt', method: 'turn/interrupt', params: { threadId, turnId } } : undefined);
  }
}
