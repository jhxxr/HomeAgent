import type { Express } from 'express';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { AppError, projectGranted, type Principal } from '../shared/protocol.js';
import { workCreateSchema, workRevisionSchema, workDecisionAnswerSchema, workResumeSchema, workIdSchema, workspaceToolSchemas, workspaceToolVisible, type Work, type WorkspaceToolName } from '../shared/workspace.js';
import { WorkspaceStore } from '../runtime/workspace-store.js';
import { saveLessonSchema } from '../runtime/workspace-lessons.js';
import { revisionBase, workspaceDependencies } from '../runtime/workspace-graph.js';
import { workspaceBudget } from '../runtime/workspace-budget.js';
import { prioritySchema } from '../runtime/workspace-queue.js';
import { reviewQuality } from '../runtime/workspace-quality.js';
import { hash, type Store } from './store.js';
import type { ServerRuntime } from './runtime.js';

// Deliberately not part of handoff_work or inspect_work: a work-bound
// credential must not be able to enumerate or opt into other works' notes.
const operatorCreateSchema = workCreateSchema.safeExtend({ useProjectLessons: z.literal(true).optional(), priority: prioritySchema.optional() });

export function workView(work: Work) {
  const { sessionId, tasks, artifacts, ...fields } = work;
  return {
    ...fields, preferencesVersion: work.preferencesVersion ?? 0,
    runBudget: workspaceBudget(work),
    reviewQuality: reviewQuality(work),
    planning: work.planning ? { ...work.planning, baseline: undefined } : undefined,
    incrementalCandidates: revisionBase(work)?.modules.map(item => item.id),
    tasks: tasks.map(({ ownerSessionId, runId, ...task }) => {
      const { failover, ...fields } = task;
      const { scopeVersion, ...switchInfo } = failover ?? {};
      return { ...fields, ...(failover ? { failover: switchInfo } : {}), executionDependencies: workspaceDependencies(work, task) };
    }),
    // Module snapshots remain diagnostic evidence; the main workspace presents published delivery artifacts.
    artifacts: artifacts.filter(item => item.published),
  };
}
export class WorkspaceService {
  readonly store: WorkspaceStore;
  constructor(private runtime: ServerRuntime, private legacy: Store) { this.store = new WorkspaceStore(runtime.store); }
  private authorize(principal: Principal, scopeKey: string, tool: WorkspaceToolName, workId?: string) {
    const scope = this.runtime.store.getScope(scopeKey);
    if (!workspaceToolVisible(principal, tool) || !scope || !projectGranted(principal, scope.deviceId, scope.projectId)
      || principal.workIds !== undefined && (!workId || !principal.workIds.includes(workId))) throw new AppError('scope_forbidden', 'Client cannot access this work', 403);
    if (tool !== 'inspect_work') this.runtime.requireScope(scopeKey);
    return scope;
  }
  private executable() {
    if (!this.runtime.localCli) throw new AppError('workspace_runtime_unavailable', 'Durable works require the local CLI runtime; existing legacy operations remain available', 409);
  }
  private audit(scopeKey: string, actor: string, tool: string, args: unknown) {
    const scope = this.runtime.store.getScope(scopeKey)!;
    this.legacy.audit({ principal: actor, deviceId: scope.deviceId, projectId: scope.projectId, tool, argsHash: hash(JSON.stringify(args)), status: 'ok', durationMs: 0 });
  }
  private queueView(scopeKey: string) {
    const state = this.store.queue.snapshot(scopeKey), capacity = this.runtime.queueCapacity(scopeKey);
    return (id: string) => ({ ...state(id), capacity });
  }
  reprioritize(id: string, raw: unknown) {
    this.executable();
    const scope = this.store.require(id).scopeKey;
    this.runtime.requireScope(scope);
    const receipt = this.store.reprioritize(id, raw);
    this.audit(scope, 'operator', 'workspace.priority', { id, raw });
    if (receipt.inserted) this.runtime.requestWake(scope);
    return { work: { ...workView(receipt.work), queue: this.queueView(scope)(id) }, inserted: receipt.inserted };
  }
  create(raw: unknown, principal?: Principal) {
    const { useProjectLessons, priority, ...input } = principal
      ? { ...workCreateSchema.parse(raw), useProjectLessons: undefined, priority: undefined } : operatorCreateSchema.parse(raw);
    this.executable();
    if (principal) this.authorize(principal, input.scopeKey, 'handoff_work'); else this.runtime.requireScope(input.scopeKey);
    const actor = principal ? `mcp:${principal.authorizationId ?? principal.id}` : 'operator';
    const receipt = this.store.create(input, actor, useProjectLessons, priority);
    this.audit(input.scopeKey, actor, 'handoff_work', { ...input, useProjectLessons, priority });
    return { work: { ...workView(receipt.work), ...(!principal ? { queue: this.queueView(input.scopeKey)(receipt.work.id) } : {}) },
      inserted: receipt.inserted };
  }
  list(scopeKey?: string, principal?: Principal) {
    if (scopeKey && principal) this.authorize(principal, scopeKey, 'inspect_work', principal.workIds?.[0]);
    const queues = new Map<string, ReturnType<WorkspaceService['queueView']>>();
    const works = this.store.list(scopeKey).filter(work => {
      if (!principal) return true;
      try { this.authorize(principal, work.scopeKey, 'inspect_work', work.id); return true; } catch { return false; }
    }).map(work => {
      const view = workView(work);
      if (principal || work.status === 'completed') return view;
      if (!queues.has(work.scopeKey)) queues.set(work.scopeKey, this.queueView(work.scopeKey));
      return { ...view, queue: queues.get(work.scopeKey)!(work.id) };
    });
    const scopes = this.runtime.store.listScopes().filter(scope => !principal || principal.workIds === undefined && projectGranted(principal, scope.deviceId, scope.projectId));
    return { works, scopes, enabled: this.runtime.config.enabled, configured: this.runtime.configured, localCli: this.runtime.localCli };
  }
  inspect(id: string, principal?: Principal) {
    const work = this.store.require(id); if (principal) this.authorize(principal, work.scopeKey, 'inspect_work', work.id);
    const runs = this.store.runs(id), sessions = new Set(runs.map(run => run.sessionId).filter(Boolean));
    const approvals = this.runtime.store.listDeferred(work.scopeKey).filter(call => sessions.has(call.sessionId) && typeof call.preview.eventId === 'string' && runs.some(run => run.eventId === call.preview.eventId && run.revision === work.revision));
    const plans = this.runtime.store.db.prepare('SELECT revision,data FROM work_revisions WHERE work_id=? ORDER BY revision').all(id).map(row => {
      const { sessionId, tasks, ...spec } = JSON.parse(row.data as string) as Work;
      return { revision: row.revision, plan: { ...spec, tasks: tasks.map(({ ownerSessionId, runId, ...task }) => task) } };
    });
    const publicRuns = runs.map(({ sessionId, executionId, ...run }) => run);
    const publicApprovals = principal ? approvals.map(({ sessionId, scopeKey, toolUseId, preview, ...call }) => ({ ...call, ...(typeof preview.diffPreview === 'string' ? { diffPreview: preview.diffPreview } : {}) })) : approvals;
    let projectLessons;
    if (!principal) {
      try {
        this.runtime.requireScope(work.scopeKey);
        projectLessons = this.store.lessons.inspect(work, runs.find(run => run.eventId === work.delivery?.runId));
      } catch (error) {
        // Old work remains inspectable after revocation; its project notes do not.
        if (!(error instanceof AppError)) throw error;
      }
    }
    return { work: { ...workView(work), ...(!principal && work.status !== 'completed' ? { queue: this.queueView(work.scopeKey)(id) } : {}) },
      runs: publicRuns, approvals: publicApprovals, revisionPlans: plans, observedAt: Date.now(),
      ...(projectLessons ? { projectLessons } : {}) };
  }
  saveLesson(id: string, raw: unknown) {
    const input = saveLessonSchema.parse(raw);
    return this.store.runtime.transaction(() => {
      const work = this.store.require(id);
      this.runtime.requireScope(work.scopeKey);
      const run = work.delivery?.runId ? this.store.run(work.delivery.runId) : undefined;
      const receipt = this.store.lessons.save(work, run, input);
      this.audit(work.scopeKey, 'operator', 'workspace.lesson.save', input);
      return receipt;
    });
  }
  revokeLesson(id: string, lessonId: string) {
    return this.store.runtime.transaction(() => {
      const work = this.store.require(id);
      this.runtime.requireScope(work.scopeKey);
      const receipt = this.store.lessons.revoke(work, lessonId);
      this.audit(work.scopeKey, 'operator', 'workspace.lesson.revoke', { id, lessonId });
      return receipt;
    });
  }
  increaseBudget(id: string, raw: unknown) {
    this.executable();
    const work = this.store.require(id);
    this.runtime.requireScope(work.scopeKey);
    const receipt = this.store.increaseBudget(id, raw);
    this.audit(work.scopeKey, 'operator', 'workspace.budget.increase', { id, raw });
    return { work: workView(receipt.work), inserted: receipt.inserted };
  }
  revise(id: string, raw: unknown, principal?: Principal) {
    const input = workRevisionSchema.parse(raw); this.executable();
    const work = this.store.require(id); if (principal) this.authorize(principal, work.scopeKey, 'revise_work', id); else this.runtime.requireScope(work.scopeKey);
    const actor = principal ? `mcp:${principal.authorizationId ?? principal.id}` : 'operator';
    const receipt = this.store.revise(id, input, actor); this.audit(work.scopeKey, actor, 'revise_work', input);
    return { work: workView(receipt.work), inserted: receipt.inserted };
  }
  answer(id: string, decisionId: string, raw: unknown, principal?: Principal) {
    const input = workDecisionAnswerSchema.parse(raw), work = this.store.require(id);
    if (principal) this.authorize(principal, work.scopeKey, 'resolve_work_decision', id); else this.runtime.requireScope(work.scopeKey);
    const actor = principal ? `mcp:${principal.authorizationId ?? principal.id}` : 'operator';
    const receipt = this.store.answer(id, decisionId, input, actor); this.audit(work.scopeKey, actor, 'resolve_work_decision', { decisionId, ...input });
    return { work: workView(receipt.work), inserted: receipt.inserted };
  }
  resume(id: string, raw: unknown, principal?: Principal) {
    const input = workResumeSchema.parse(raw), work = this.store.require(id);
    if (principal) this.authorize(principal, work.scopeKey, 'resume_work', id); else this.runtime.requireScope(work.scopeKey);
    const actor = principal ? `mcp:${principal.authorizationId ?? principal.id}` : 'operator';
    const receipt = this.store.resume(id, input, actor); this.audit(work.scopeKey, actor, 'resume_work', input);
    return { work: workView(receipt.work), inserted: receipt.inserted };
  }
  result(id: string, runId: string, principal?: Principal) {
    const work = this.store.require(id); if (principal) this.authorize(principal, work.scopeKey, 'inspect_work', id);
    const result = this.store.result(id, runId), { sessionId, executionId, ...run } = result.run;
    return { ...result, run };
  }
  artifact(id: string, artifactId: string, principal?: Principal) {
    const work = this.store.require(id); if (principal) this.authorize(principal, work.scopeKey, 'inspect_work', id);
    return this.store.artifact(id, artifactId);
  }
  acknowledge(id: string, revision: number, principal?: Principal) {
    const work = this.store.require(id); if (principal) this.authorize(principal, work.scopeKey, 'inspect_work', id);
    const updated = this.store.acknowledge(id, revision, principal?.id ?? 'operator'); return { work: workView(updated) };
  }
  call(principal: Principal, name: WorkspaceToolName, raw: unknown): unknown {
    switch (name) {
      case 'handoff_work': return this.create(workspaceToolSchemas.handoff_work.parse(raw), principal);
      case 'inspect_work': {
        const args = workspaceToolSchemas.inspect_work.parse(raw);
        if (!args.workId) return this.list(args.scopeKey, principal);
        const result = this.inspect(args.workId, principal);
        if (args.scopeKey && result.work.scopeKey !== args.scopeKey) throw new AppError('scope_forbidden', 'Work is outside the requested scope', 403);
        const artifact = args.artifactId ? this.artifact(args.workId, args.artifactId, principal) : undefined;
        const runResult = args.runId ? this.result(args.workId, args.runId, principal) : undefined;
        if (args.acknowledgeRevision) result.work = this.acknowledge(args.workId, args.acknowledgeRevision, principal).work;
        return { ...result, ...(artifact ? { artifact } : {}), ...(runResult ? { runResult } : {}) };
      }
      case 'revise_work': { const { workId, ...input } = workspaceToolSchemas.revise_work.parse(raw); return this.revise(workId, input, principal); }
      case 'resolve_work_decision': { const { workId, decisionId, ...input } = workspaceToolSchemas.resolve_work_decision.parse(raw); return this.answer(workId, decisionId, input, principal); }
      case 'resume_work': { const { workId, ...input } = workspaceToolSchemas.resume_work.parse(raw); return this.resume(workId, input, principal); }
    }
  }
}

/** Installed behind the administrator browser session and existing CSRF gate. */
export function installWorkspaceRoutes(app: Express, runtime: ServerRuntime, legacy: Store) {
  const service = runtime.workspaces, id = (value: unknown) => workIdSchema.parse(value);
  app.get('/api/workspaces', (req, res) => res.json(service.list(req.query.scopeKey === undefined ? undefined : z.string().min(1).max(180).parse(req.query.scopeKey))));
  app.post('/api/workspaces', (req, res) => { const receipt = service.create(req.body); res.status(receipt.inserted ? 201 : 200).json(receipt); });
  app.get('/api/workspaces/:id', (req, res) => res.json(service.inspect(id(req.params.id))));
  app.post('/api/workspaces/:id/priority', (req, res) => res.json(service.reprioritize(id(req.params.id), req.body)));
  app.post('/api/workspaces/:id/lessons', (req, res) => res.json(service.saveLesson(id(req.params.id), req.body)));
  app.post('/api/workspaces/:id/lessons/:lessonId/revoke', (req, res) => res.json(service.revokeLesson(id(req.params.id), id(req.params.lessonId))));
  app.post('/api/workspaces/:id/budget', (req, res) => res.json(service.increaseBudget(id(req.params.id), req.body)));
  app.get('/api/workspaces/:id/runs/:runId', (req, res) => res.json(service.result(id(req.params.id), id(req.params.runId))));
  app.post('/api/workspaces/:id/revisions', (req, res) => { const receipt = service.revise(id(req.params.id), req.body); res.status(receipt.inserted ? 202 : 200).json(receipt); });
  app.post('/api/workspaces/:id/decisions/:decisionId/resolve', (req, res) => res.json(service.answer(id(req.params.id), id(req.params.decisionId), req.body)));
  app.post('/api/workspaces/:id/resume', (req, res) => res.json(service.resume(id(req.params.id), req.body)));
  app.post('/api/workspaces/:id/acknowledge', (req, res) => {
    const { revision } = z.object({ revision: z.number().int().positive() }).strict().parse(req.body); res.json(service.acknowledge(id(req.params.id), revision));
  });
  app.get('/api/workspaces/:id/artifacts/:artifactId/content', (req, res) => {
    const { artifact, contentBase64 } = service.artifact(id(req.params.id), id(req.params.artifactId));
    const extension = ({ 'text/plain': 'txt', 'text/markdown': 'md', 'text/html': 'html', 'application/json': 'json', 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' } as const)[artifact.mediaType];
    const filename = encodeURIComponent(artifact.path.split('/').at(-1) || `artifact.${extension}`).replace(/[!'()*]/g, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
    // Opaque-origin sandbox keeps untrusted HTML away from cookies, storage, API and parent DOM.
    res.set({ 'X-Frame-Options': 'SAMEORIGIN', 'Content-Security-Policy': "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'", 'Content-Disposition': `inline; filename="artifact-${artifact.id}.${extension}"; filename*=UTF-8''${filename}`, 'Cache-Control': 'no-store' });
    res.type(artifact.mediaType).send(Buffer.from(contentBase64, 'base64'));
  });
  app.post('/api/workspaces/:id/access-token', (req, res) => {
    const work = service.store.require(id(req.params.id));
    const input = z.object({ name: z.string().trim().min(1).max(100), expiresDays: z.number().int().min(1).max(30).default(1), readOnly: z.boolean().default(false) }).strict().parse(req.body);
    const scope = runtime.requireScope(work.scopeKey), family = randomUUID(), expires = Date.now() + input.expiresDays * 86400000;
    const token = legacy.mintToken({ id: `work:${family}`, kind: 'pat', clientId: input.name, family, scopes: input.readOnly ? ['read'] : ['read', 'write'], devices: [scope.deviceId], projects: [scope.projectId], projectGrants: { [scope.deviceId]: [scope.projectId] }, workIds: [work.id], tools: input.readOnly ? ['inspect_work'] : ['inspect_work', 'revise_work', 'resolve_work_decision', 'resume_work'], expires });
    legacy.audit({ principal: 'admin', deviceId: scope.deviceId, projectId: scope.projectId, tool: 'work.access_token', argsHash: hash(work.id), status: 'ok', durationMs: 0 });
    res.status(201).json({ token, tokenId: hash(token), workId: work.id, expires });
  });
}
