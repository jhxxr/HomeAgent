import type { Express } from 'express';
import { z } from 'zod';
import { grantPermissionsSchema, permissionDuration, permissionProjectSchema, type AuthorizationPolicy, type GrantPermissions } from '../shared/permissions.js';
import { AppError, RUNNER_PROTOCOL, SCOPES, projectGranted } from '../shared/protocol.js';
import { toolDefinitions, serverToolSchemas } from '../shared/tools.js';
import { hash, type ClientToken, type Device, type Store } from './store.js';
import type { Hub } from './hub.js';
import { configuredProjects, knownProjectIds } from './projects.js';
import { delegationToolDefinitions, delegationToolSchemas } from '../shared/delegation.js';
import { workspaceToolDefinitions, workspaceToolSchemas } from '../shared/workspace.js';

function grantView(store: Store, token: ClientToken): GrantPermissions {
  const devices = store.all<Device>('devices').filter(device => !device.revoked && !device.assistSessionId && (!token.devices || token.devices.includes(device.id)));
  return {
    bindingMode: token.bindingMode ?? 'bound_projects', displayName: token.displayName ?? token.clientId,
    scopes: token.scopes,
    devices: devices.map(device => device.id),
    projectGrants: Object.fromEntries(devices.map(device => {
      const ids = token.projectGrants?.[device.id] ?? token.projects ?? configuredProjects(device).map(project => project.id);
      return [device.id, [...new Set(ids)].filter(id => projectGranted(token, device.id, id))];
    })),
    tools: token.tools ?? null,
    ...(token.workIds !== undefined ? { workIds: token.workIds } : {}),
    machineAccess: token.machineAccess ?? false,
    unrestrictedExecution: token.unrestrictedExecution ?? false,
  };
}
export function permissionState(store: Store) {
  const groups = new Map<string, ClientToken[]>();
  for (const token of store.all<ClientToken>('tokens')) {
    if (token.revoked || token.expires <= Date.now()) continue;
    const list = groups.get(token.family) ?? []; list.push(token); groups.set(token.family, list);
  }
  const authorizations = [...groups.entries()].map(([id, tokens]) => {
    tokens.sort((a, b) => b.created - a.created);
    const token = tokens[0]!, effective = store.resolvePermissions(token);
    const policy = store.get<AuthorizationPolicy>('authorizations', id);
    const temporary = policy?.temporary && policy.temporary.expiresAt > Date.now() ? policy.temporary : undefined;
    return {
      id, clientId: token.clientId, kind: token.kind === 'pat' ? 'pat' : 'oauth', revision: policy?.revision ?? 0,
      expires: Math.max(...tokens.map(token => token.expires)), temporaryExpiresAt: temporary?.expiresAt ?? null,
      permissions: grantView(store, effective),
      permanentPermissions: policy?.permanent ?? grantView(store, token),
    };
  });
  return { authorizations, permissionTools: [...delegationToolDefinitions, ...workspaceToolDefinitions, { name: 'list_devices', description: '管理员内部设备发现（不在公共 MCP 暴露）' }, ...toolDefinitions].map(({ name, description }) => ({ name, description })), scopes: SCOPES };
}
export function installPermissionRoutes(app: Express, store: Store, hub: Hub) {
  app.post('/api/devices/:id/permissions', (req, res) => {
    const device = store.get<Device>('devices', String(req.params.id));
    if (!device || device.revoked) throw new AppError('not_found', 'Device not found', 404);
    if (device.assistSessionId) throw new AppError('assist_forbidden', 'Remote Assist permissions can only be approved locally', 403);
    const body = z.object({ expectedRevision: z.number().int().min(0), projects: z.array(permissionProjectSchema).max(100), durationMinutes: permissionDuration }).strict().parse(req.body);
    if (body.expectedRevision !== (device.permissions?.revision ?? 0)) throw new AppError('revision_conflict', '设备权限已变化，请重新打开编辑器', 409);
    if (new Set(body.projects.map(project => project.id)).size !== body.projects.length) throw new AppError('duplicate_project', '项目 ID 必须唯一');
    const retained = new Set(configuredProjects(device).map(project => project.id)), known = knownProjectIds(store, device);
    if (body.projects.some(project => known.has(project.id) && !retained.has(project.id))) throw new AppError('project_id_retired', '已移除的项目 ID 不能重新使用，请添加具有新 ID 的项目');
    for (const project of body.projects) known.add(project.id);
    device.knownProjectIds = [...known];
    const expiresAt = body.durationMinutes === null ? null : Date.now() + body.durationMinutes * 60000;
    if (!expiresAt) device.permanentProjects = body.projects;
    device.permissions = { revision: body.expectedRevision + 1, projects: body.projects, expiresAt, fallbackProjects: device.permanentProjects ?? [] };
    device.permissionAppliedRevision = undefined; device.permissionError = undefined;
    store.put('devices', device.id, device);
    store.audit({ principal: 'admin', deviceId: device.id, projectId: '', tool: expiresAt ? 'device.permissions_temporary' : 'device.permissions_updated', argsHash: hash(JSON.stringify(body)), status: 'ok', durationMs: 0 });
    hub.sendPermissions(device.id);
    res.json({ revision: device.permissions.revision, expiresAt, status: 'pending', message: '已保存，等待 Runner 应用。应用时会取消该设备正在进行的调用并停止托管任务。' });
  });
  app.post('/api/authorizations/:id/permissions', (req, res) => {
    const id = String(req.params.id);
    const tokens = store.all<ClientToken>('tokens').filter(token => token.family === id && !token.revoked && token.expires > Date.now());
    if (!tokens.length) throw new AppError('not_found', 'Authorization not found', 404);
    const body = z.object({ expectedRevision: z.number().int().min(0), permissions: grantPermissionsSchema.optional(), durationMinutes: permissionDuration.optional(), restoreTemporary: z.boolean().default(false) }).strict().parse(req.body);
    const policy = store.get<AuthorizationPolicy>('authorizations', id) ?? { revision: 0 };
    if (policy.revision !== body.expectedRevision) throw new AppError('revision_conflict', '客户端授权已变化，请重新打开编辑器', 409);
    if (body.restoreTemporary) delete policy.temporary;
    else {
      if (!body.permissions || body.durationMinutes === undefined) throw new AppError('invalid_input', '请选择授权内容和有效时间');
      const permission = body.permissions;
      if (permission.bindingMode !== 'none' && !permission.devices.length) throw new AppError('invalid_device', 'Bound agents require at least one paired device');
      const previous = grantView(store, store.resolvePermissions(tokens[0]!));
      // Existing editors which do not expose work confinement cannot silently remove it.
      permission.workIds ??= previous.workIds;
      for (const workId of permission.workIds ?? []) {
        const work = store.db.prepare('SELECT s.device_id,s.project_id FROM works w JOIN runtime_scopes s ON s.scope_key=w.scope_key WHERE w.id=?').get(workId);
        if (!work || !permission.devices.includes(work.device_id as string) || !permission.projectGrants[work.device_id as string]?.includes(work.project_id as string)) throw new AppError('invalid_work', 'Work confinement must name an authorized project work');
      }
      for (const deviceId of permission.devices) {
        const device = store.get<Device>('devices', deviceId);
        if (!device || device.revoked) throw new AppError('invalid_device', '请选择有效设备');
        if (device.assistSessionId) throw new AppError('assist_forbidden', 'Assistance devices cannot be added to ordinary grants', 403);
        if (body.durationMinutes !== null && device.runnerProtocol !== RUNNER_PROTOCOL) throw new AppError('runner_not_ready', '请先连接 Runner，再设置临时客户端授权', 409);
        const catalog = configuredProjects(device);
        if ((permission.projectGrants[deviceId] ?? []).some(id => !catalog.some(project => project.id === id) && !previous.projectGrants[deviceId]?.includes(id))) throw new AppError('invalid_project', '请选择已保存项目，或保留此授权原有的暂不可用项目');
      }
      if (Object.keys(permission.projectGrants).some(deviceId => !permission.devices.includes(deviceId))) throw new AppError('invalid_project', '项目授权必须属于已选设备');
      if (permission.tools?.some(name => name !== 'list_devices' && !Object.hasOwn(serverToolSchemas, name) && !Object.hasOwn(delegationToolSchemas, name) && !Object.hasOwn(workspaceToolSchemas, name))) throw new AppError('invalid_tool', '未知工具权限');
      if (body.durationMinutes === null) { policy.permanent = permission; delete policy.temporary; }
      else policy.temporary = { permissions: permission, expiresAt: Date.now() + body.durationMinutes * 60000 };
    }
    policy.revision++;
    store.put('authorizations', id, policy);
    for (const token of tokens) {
      if (token.scopeLimit !== undefined) {
        delete token.scopeLimit;
        store.put('tokens', token.tokenHash, token);
      }
    }
    store.emit('permissionsChanged', id);
    store.audit({ principal: 'admin', deviceId: '', projectId: '', tool: body.restoreTemporary ? 'authorization.temporary_cancelled' : policy.temporary ? 'authorization.temporary_updated' : 'authorization.updated', argsHash: hash(JSON.stringify(body)), status: 'ok', durationMs: 0 });
    res.json({ revision: policy.revision, temporaryExpiresAt: policy.temporary?.expiresAt ?? null, message: '权限已更新；已取消该授权正在进行的调用，并通知 Runner 停止其托管任务。' });
  });
}
