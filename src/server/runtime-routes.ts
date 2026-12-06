import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Express, Request } from 'express';
import { z } from 'zod';
import { AppError } from '../shared/protocol.js';
import { cronRequiresPrecheck, nextCronRun } from '../runtime/timers.js';
import { Limiter } from './security.js';
import type { ServerRuntime } from './runtime.js';
import type { Hub } from './hub.js';
import { hash, type Device, type Store } from './store.js';
import { accessModeSchema, harnessKindSchema, thinkingLevelSchema } from '../shared/protocol-v2.js';

export const runtimeRawBodies = new WeakMap<object, Buffer>();
const scopeKey = z.string().regex(/^[A-Za-z0-9_.-]+:[A-Za-z0-9_.:-]{1,160}$/);
const id = z.string().min(1).max(160);
const precheck = z.object({ executable: z.string().min(1).max(4096), args: z.array(z.string().max(8192)).max(64).default([]), cwd: z.string().max(4096).default('.'), timeoutMs: z.number().int().min(100).max(10000).default(5000) }).strict();
const eventInput = z.object({
  scopeKey, text: z.string().trim().min(1).max(32768), dedupeKey: z.string().min(1).max(200).optional(), sessionId: z.string().uuid().optional(),
  harness: harnessKindSchema.optional(), isolatedWorktree: z.boolean().optional(), model: z.string().regex(/^[\w./:@-]{1,128}$/).optional(),
  thinking: thinkingLevelSchema.optional(), access: accessModeSchema.optional(),
}).strict();
const scopeInput = z.object({ scopeKey, deviceId: z.string().uuid(), projectId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), enabled: z.boolean().default(true),
  allowWrites: z.boolean().default(false), allowExecution: z.boolean().default(false), allowGit: z.boolean().default(false), worktreeOnly: z.boolean().default(true) }).strict();
const queryScope = (req: Request) => req.query.scopeKey === undefined ? undefined : scopeKey.parse(req.query.scopeKey);
const memoryFailure = (error: unknown): never => {
  const text = error instanceof Error ? error.message : '';
  throw new AppError(/Memory file not found/.test(text) ? 'memory_not_found' : 'memory_rejected',
    /Memory file not found/.test(text) ? 'Memory file not found; create a new draft to write it' : 'Memory path or content violates the scope memory limits', /Memory file not found/.test(text) ? 404 : 400);
};

/** Install before /api's browser-session gate. The HMAC covers timestamp + exact request bytes. */
export function installRuntimeHooks(app: Express, runtime: ServerRuntime) {
  const limiter = new Limiter(120, 60000);
  app.post('/hooks/runtime/:scopeKey', (req, res) => {
    if (!runtime.config.webhookSecret) throw new AppError('not_found', 'Webhook ingress is not configured', 404);
    const timestamp = req.get('x-homeagent-timestamp') ?? '', delivery = req.get('x-homeagent-delivery') ?? '';
    const signature = req.get('x-homeagent-signature') ?? '';
    const raw = runtimeRawBodies.get(req);
    if (!raw || !/^\d{10}$/.test(timestamp) || Math.abs(Date.now() - Number(timestamp) * 1000) > 300000 || !/^[A-Za-z0-9_.:-]{1,160}$/.test(delivery) || !/^sha256=[a-f0-9]{64}$/.test(signature)) {
      throw new AppError('invalid_signature', 'Invalid or expired webhook signature', 401);
    }
    const key = scopeKey.parse(req.params.scopeKey);
    const expected = createHmac('sha256', runtime.config.webhookSecret).update(`v1\n${timestamp}\n${key}\n${delivery}\n`).update(raw).digest();
    if (!timingSafeEqual(expected, Buffer.from(signature.slice(7), 'hex'))) throw new AppError('invalid_signature', 'Invalid webhook signature', 401);
    limiter.hit(key);
    const payload = z.object({ text: z.string().trim().min(1).max(32768), data: z.record(z.string(), z.unknown()).optional() }).strict().parse(req.body);
    const receipt = runtime.submit(key, payload.text, { source: 'webhook', dedupeKey: delivery, payload: payload.data });
    res.status(receipt.inserted ? 202 : 200).json({ id: receipt.event.id, inserted: receipt.inserted });
  });
}

/** Called after the existing browser authentication and CSRF middleware. */
export function installRuntimeRoutes(app: Express, runtime: ServerRuntime, store: Store, hub: Hub) {
  const audited = (tool: string, payload: unknown) => store.audit({ principal: 'admin', deviceId: '', projectId: '', tool: `runtime.${tool}`, argsHash: hash(JSON.stringify(payload)), status: 'ok', durationMs: 0 });
  app.get('/api/runtime/state', (_req, res) => res.json(runtime.state()));
  app.get('/api/runtime/events', (req, res) => res.json({ events: runtime.store.listEvents(queryScope(req), 200) }));
  app.get('/api/runtime/events/:id', (req, res) => {
    const key = scopeKey.parse(req.query.scopeKey), event = runtime.store.getEvent(z.string().uuid().parse(req.params.id));
    if (!event || event.scopeKey !== key) throw new AppError('not_found', 'Event not found in this scope', 404);
    res.json({ event });
  });
  app.post('/api/runtime/events', (req, res) => {
    const { scopeKey, text, dedupeKey, sessionId, ...payload } = eventInput.parse(req.body);
    if (payload.access === 'full') payload.isolatedWorktree = false;
    const receipt = runtime.submitFromBrowser(scopeKey, text, { dedupeKey, sessionId, payload });
    audited(payload.access === 'native_full' ? `event.native_full.${payload.harness}` : 'event', { scopeKey, eventId: receipt.event.id, ...(payload.access === 'native_full' ? { access: payload.access, harness: payload.harness } : {}) });
    res.status(receipt.inserted ? 202 : 200).json({ ...receipt.event, event: receipt.event, inserted: receipt.inserted });
  });
  app.get('/api/runtime/sessions/:id', (req, res) => {
    const session = runtime.store.getSession(z.string().uuid().parse(req.params.id));
    if (!session) throw new AppError('not_found', 'Session not found', 404);
    res.json(session);
  });
  app.post('/api/runtime/scopes', async (req, res) => {
    const body = scopeInput.parse(req.body), device = store.get<Device>('devices', body.deviceId);
    if (!device || device.revoked || device.assistSessionId) throw new AppError('invalid_device', 'Select a registered ordinary Runner');
    const permissions = device.permissions;
    const projects = permissions ? permissions.expiresAt && permissions.expiresAt <= Date.now() ? permissions.fallbackProjects : permissions.projects : [];
    const project = projects.find(item => item.id === body.projectId);
    if (!project) throw new AppError('invalid_project', 'Select an authorized device project');
    if (body.allowWrites && project.readOnly) throw new AppError('scope_forbidden', 'Device project is read only', 403);
    if (body.allowGit && !project.allowGitWrite) throw new AppError('scope_forbidden', 'Device project does not permit Git writes', 403);
    if (runtime.store.listScopes().some(scope => scope.scopeKey !== body.scopeKey && scope.deviceId === body.deviceId && scope.projectId === body.projectId)) throw new AppError('scope_conflict', 'This workspace already has a serial scope', 409);
    const old = runtime.store.getScope(body.scopeKey), now = Math.max(Date.now(), (old?.updatedAt ?? 0) + 1);
    if (old && (old.deviceId !== body.deviceId || old.projectId !== body.projectId)) throw new AppError('scope_conflict', 'Create a new scope for a different workspace', 409);
    if (old) {
      hub.cancelRuntimeScope(old.scopeKey);
      await runtime.worker.cancelScope(old.scopeKey);
    }
    const scope = runtime.store.upsertScope({ ...body, createdAt: old?.createdAt ?? now, updatedAt: now, rootHash: hash(project.root), permissionRevision: permissions!.revision });
    hub.syncRuntimeAuthorizations(scope.deviceId);
    if (old && old.deviceId !== scope.deviceId) hub.syncRuntimeAuthorizations(old.deviceId);
    runtime.ensureDreaming(scope); audited('scope', scope);
    if (scope.enabled) runtime.requestWake(scope.scopeKey);
    res.status(old ? 200 : 201).json(scope);
  });
  app.post('/api/runtime/approvals/:id/resolve', (req, res) => {
    const decision = z.object({ decision: z.enum(['approved', 'rejected']) }).strict().parse(req.body);
    const call = runtime.store.getDeferred(id.parse(req.params.id));
    if (!call) throw new AppError('not_found', 'Approval not found', 404);
    runtime.requireScope(call.scopeKey);
    if (call.expiresAt <= Date.now()) throw new AppError('approval_expired', 'Approval has expired; request a new preview', 410);
    if (call.state !== 'pending' || call.decision !== null) throw new AppError('approval_consumed', 'Approval has already been resolved', 409);
    const receipt = runtime.resolveApprovalFromAdmin(call.id, decision.decision);
    audited('approval', { id: call.id, ...decision }); res.json(receipt);
  });
  app.get('/api/runtime/timers', (req, res) => res.json({ timers: runtime.store.listTimers(queryScope(req)) }));
  app.post('/api/runtime/timers', (req, res) => {
    const body = z.object({ scopeKey, prompt: z.string().trim().min(1).max(8192), intervalSec: z.number().int().min(60).max(31536000).optional(),
      cronExpr: z.string().min(5).max(100).optional(), nextRunAt: z.number().int().min(Date.now()).max(8640000000000000).optional(), precheck: precheck.optional() }).strict().parse(req.body);
    const scope = runtime.requireScope(body.scopeKey);
    if (body.intervalSec && body.cronExpr) throw new AppError('invalid_timer', 'Choose a cron expression or an interval');
    if (!body.intervalSec && !body.cronExpr && !body.nextRunAt) throw new AppError('invalid_timer', 'Choose a due time, interval, or cron expression');
    if (body.precheck && !scope.allowExecution) throw new AppError('probe_forbidden', 'Enable execution for this scope before configuring a probe', 403);
    let nextRunAt: number, frequent: boolean;
    try {
      const nextCron = body.cronExpr ? nextCronRun(body.cronExpr, Date.now()) : undefined;
      nextRunAt = body.nextRunAt ?? nextCron ?? Date.now() + body.intervalSec! * 1000;
      frequent = body.intervalSec !== undefined && body.intervalSec < 3600 || body.cronExpr !== undefined && cronRequiresPrecheck(body.cronExpr);
    } catch { throw new AppError('invalid_timer', 'Choose a valid five-field cron expression with a future occurrence', 400); }
    if (runtime.localCli && frequent && !body.precheck) throw new AppError('precheck_required', 'Schedules more frequent than hourly require a local precheck', 400);
    const timer = runtime.store.putTimer({ id: randomUUID(), scopeKey: body.scopeKey, kind: 'schedule', cronExpr: body.cronExpr ?? null, intervalSec: body.intervalSec ?? null,
      sessionId: null, precheck: body.precheck ?? null, lastHash: null, nextRunAt, prompt: body.prompt, enabled: true, followupDepth: 0 });
    audited('timer_created', { id: timer.id, scopeKey: timer.scopeKey }); res.status(201).json(timer);
  });
  app.post('/api/runtime/timers/:id', (req, res) => {
    const body = z.object({ enabled: z.boolean() }).strict().parse(req.body), timer = runtime.store.getTimer(id.parse(req.params.id));
    if (!timer) throw new AppError('not_found', 'Timer not found', 404);
    const updated = runtime.store.putTimer({ ...timer, enabled: body.enabled }); audited('timer_updated', { id: timer.id, ...body }); res.json(updated);
  });
  app.delete('/api/runtime/timers/:id', (req, res) => {
    const timer = runtime.store.getTimer(id.parse(req.params.id));
    if (!timer) throw new AppError('not_found', 'Timer not found', 404);
    runtime.store.deleteTimer(timer.id); audited('timer_deleted', { id: timer.id }); res.json({ deleted: true });
  });
  app.get('/api/runtime/memory', async (req, res) => {
    const key = scopeKey.parse(req.query.scopeKey), file = z.string().min(1).max(512).default('MEMORY.md').parse(req.query.path);
    if (!runtime.store.getScope(key)) throw new AppError('scope_not_found', 'Scope is not registered', 404);
    try { res.json({ files: await runtime.memory.list(key), path: file, content: await runtime.memory.read(key, file) }); }
    catch (error) { memoryFailure(error); }
  });
  app.post('/api/runtime/memory', async (req, res) => {
    const body = z.object({ scopeKey, path: z.string().min(1).max(512), content: z.string().max(262144) }).strict().parse(req.body);
    if (!runtime.store.getScope(body.scopeKey)) throw new AppError('scope_not_found', 'Scope is not registered', 404);
    try { await runtime.writeMemory(body.scopeKey, body.path, body.content); }
    catch (error) { memoryFailure(error); }
    audited('memory_written', { scopeKey: body.scopeKey, path: body.path }); res.json({ saved: true });
  });
  app.get('/api/runtime/outbox', (req, res) => res.json({ items: runtime.store.listOutbox(queryScope(req), 200) }));
}
