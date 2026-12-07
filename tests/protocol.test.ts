import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createHomeServer } from '../src/server/app.js';
import { accessModeSchema, LOCAL_HARNESS_TURN_SETTINGS_CAPABILITY, LOCAL_HARNESS_NATIVE_FULL_CAPABILITY, runExecuteSchema, runnerHelloV2Schema, runProgressSchema } from '../src/shared/protocol-v2.js';
import { fixture, freePort } from './helpers.js';

test('official v2 client negotiates 2026 discovery/envelopes while legacy 2025 remains usable', async t => {
  const f = await fixture(), port = await freePort(), base = `http://127.0.0.1:${port}`;
  const relay = createHomeServer({ host: '127.0.0.1', port, publicUrl: base, db: path.join(f.directory, 'server.sqlite'), password: 'protocol-test-password', sessionSecret: 's'.repeat(64), trustProxyHops: 0, retentionDays: 90 });
  await relay.listen();
  const clients: Client[] = [];
  t.after(async () => { for (const client of clients) await client.close(); await relay.close(); await f.cleanup(); });
  const deviceId = randomUUID();
  relay.store.put('devices', deviceId, { id: deviceId, name: 'protocol-device', tokenHash: 'not-a-valid-device-token', revoked: false, paused: false, projects: [{ id: 'workspace', name: 'Workspace' }], platform: '', lastSeen: 0, created: Date.now() });
  const token = relay.store.mintToken({ id: 'protocol-owner', clientId: 'protocol-test', family: randomUUID(), kind: 'pat', scopes: ['read', 'write'], devices: [deviceId], projects: ['workspace'], expires: Date.now() + 60000 });
  const modern = new Client({ name: 'modern-test', version: '1' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
  clients.push(modern);
  const requests: { method: string; version?: string }[] = [];
  const transport = new StreamableHTTPClientTransport(new URL(base + '/mcp'), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
    fetch: async (input, init) => {
      if (typeof init?.body === 'string') {
        const body = JSON.parse(init.body);
        requests.push({ method: body.method, version: body.params?._meta?.['io.modelcontextprotocol/protocolVersion'] });
      }
      const response = await fetch(input, init);
      assert.equal(response.headers.get('mcp-session-id'), null, 'stateless MCP must not create transport sessions');
      return response;
    },
  });
  await modern.connect(transport);
  assert.equal(modern.getProtocolEra(), 'modern');
  const serverInfo = modern.getServerVersion()!;
  assert.equal(serverInfo.title, 'HomeAgent');
  assert.equal(serverInfo.websiteUrl, base);
  assert.deepEqual(serverInfo.icons, [{ src: base + '/assets/icon.png', mimeType: 'image/png', sizes: ['1254x1254'] }]);
  // Clients fetch branding separately from MCP, without bearer tokens or browser cookies.
  const icon = await fetch(serverInfo.icons![0]!.src);
  assert.equal(icon.status, 200);
  assert.equal(icon.headers.get('content-type'), 'image/png');
  const image = Buffer.from(await icon.arrayBuffer());
  assert.deepEqual(image, await readFile(new URL('../public/icon.png', import.meta.url)));
  assert.equal(`${image.readUInt32BE(16)}x${image.readUInt32BE(20)}`, serverInfo.icons![0]!.sizes![0]);
  const delegationTools = ['delegate_run', 'handoff_work', 'inspect_runs', 'inspect_work', 'list_runners', 'resolve_approval', 'resolve_work_decision', 'resume_work', 'revise_work', 'steer_or_reply'];
  const modernTools = (await modern.listTools()).tools;
  assert.deepEqual(modernTools.map(tool => tool.name).sort(), delegationTools);
  assert.deepEqual(modernTools.filter(tool => tool.annotations?.readOnlyHint).map(tool => tool.name).sort(), ['inspect_runs', 'inspect_work', 'list_runners']);
  const runners = await modern.callTool({ name: 'list_runners', arguments: {} });
  assert.ok(!runners.isError);
  const expectedRunners = [{ id: deviceId, name: 'protocol-device', platform: '', online: false, harnesses: [], projects: [{ id: 'workspace' }], scopes: [] }];
  assert.deepEqual(JSON.parse((runners.content![0] as { text: string }).text), expectedRunners);
  assert.ok(requests.some(request => request.method === 'server/discover'));
  assert.ok(requests.filter(request => request.method === 'tools/list' || request.method === 'tools/call').every(request => request.version === '2026-07-28'));
  const legacy = new Client({ name: 'legacy-test', version: '1' }, { supportedProtocolVersions: ['2025-06-18'], versionNegotiation: { mode: 'legacy' } });
  clients.push(legacy);
  await legacy.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp'), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  assert.equal(legacy.getProtocolEra(), 'legacy');
  assert.deepEqual(legacy.getServerVersion(), serverInfo);
  assert.deepEqual((await legacy.listTools()).tools.map(tool => tool.name).sort(), delegationTools);
  const legacyRunners = await legacy.callTool({ name: 'list_runners', arguments: {} });
  assert.ok(!legacyRunners.isError);
  assert.deepEqual(JSON.parse((legacyRunners.content![0] as { text: string }).text), expectedRunners);
  const readToken = relay.store.mintToken({ id: 'protocol-reader', clientId: 'protocol-test', family: randomUUID(), kind: 'pat', scopes: ['read'], devices: [deviceId], projects: ['workspace'], expires: Date.now() + 60000 });
  const readOnly = new Client({ name: 'read-only-test', version: '1' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
  clients.push(readOnly);
  await readOnly.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp'), { requestInit: { headers: { Authorization: `Bearer ${readToken}` } } }));
  assert.deepEqual((await readOnly.listTools()).tools.map(tool => tool.name).sort(), ['inspect_runs', 'inspect_work', 'list_runners']);
  const unauthenticated = await fetch(base + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: {} }) });
  assert.equal(unauthenticated.status, 401);
  const unsupported = await fetch(base + '/mcp', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2099-01-01', 'io.modelcontextprotocol/clientCapabilities': {}, 'io.modelcontextprotocol/clientInfo': { name: 'invalid-version', version: '1' } } } }) });
  assert.equal(unsupported.status, 400);
  const rejected = await unsupported.json() as any;
  assert.ok(rejected.error); assert.ok(!rejected.result);
});

test('run progress accepts legacy summaries and optional models within the UTF-8 byte limit', () => {
  const progress = { type: 'run.progress' as const, eventId: randomUUID(), sessionId: randomUUID(), summary: 'Inspecting the project' };
  assert.deepEqual(runProgressSchema.parse(progress), progress);
  for (const model of ['gpt-5.4', 'anthropic/claude-sonnet-4-6', 'x'.repeat(256), 'é'.repeat(128)]) {
    const reported = { ...progress, summary: '', model };
    assert.deepEqual(runProgressSchema.parse(reported), reported, 'a model-only update may have an empty summary');
  }
});

for (const [description, model] of [
  ['empty', ''], ['spaces only', '   '], ['tab only', '\t'], ['NUL', 'model\0suffix'],
  ['carriage return', 'model\rsuffix'], ['line feed', 'model\nsuffix'],
  ['257 ASCII bytes', 'x'.repeat(257)], ['258 UTF-8 bytes', 'é'.repeat(129)],
  ['number', 42], ['boolean', true], ['null', null], ['array', ['gpt-5.4']], ['object', { name: 'gpt-5.4' }],
] as const) test(`run progress rejects a model that is ${description}`, () => {
  const progress = { type: 'run.progress', eventId: randomUUID(), sessionId: randomUUID(), summary: 'Inspecting', model };
  assert.equal(runProgressSchema.safeParse(progress).success, false);
});

test('native full is additive, has no default elevation and retains strict legacy protocol validation', () => {
  assert.equal(LOCAL_HARNESS_TURN_SETTINGS_CAPABILITY, 'local_harness_turn_settings_v1');
  assert.equal(LOCAL_HARNESS_NATIVE_FULL_CAPABILITY, 'local_harness_native_full_v1');
  assert.deepEqual(accessModeSchema.options, ['readonly', 'worktree', 'full', 'native_full']);
  assert.equal(runExecuteSchema.shape.access.parse(undefined), 'worktree');
  assert.equal(runExecuteSchema.shape.access.parse('full'), 'full');
  assert.equal(runExecuteSchema.shape.access.parse('native_full'), 'native_full');
  const hello = { type: 'runner.hello', runnerId: randomUUID(), platform: process.platform, harnesses: [], workspaces: {} };
  assert.deepEqual(runnerHelloV2Schema.parse(hello), hello);
  assert.deepEqual(runnerHelloV2Schema.parse({ ...hello, models: [{ harness: 'pi', id: 'provider/model', thinking: ['off', 'high'] }] }).models,
    [{ harness: 'pi', id: 'provider/model', thinking: ['off', 'high'] }]);
  assert.equal(runnerHelloV2Schema.safeParse({ ...hello, nativeFull: true }).success, false, 'native opt-in belongs to initial device capabilities');
});

test('run progress rejects unknown extra keys with and without a model', () => {
  const progress = { type: 'run.progress', eventId: randomUUID(), sessionId: randomUUID(), summary: 'Inspecting' };
  assert.equal(runProgressSchema.safeParse({ ...progress, unexpected: true }).success, false);
  assert.equal(runProgressSchema.safeParse({ ...progress, model: 'gpt-5.4', unexpected: true }).success, false);
});
