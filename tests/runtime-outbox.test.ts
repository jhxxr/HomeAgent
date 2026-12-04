import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { OutboxDispatcher } from '../src/runtime/outbox.js';
import { OUTBOX_DEDUPE_MS, OUTBOX_MAX_ATTEMPTS, RuntimeStore } from '../src/runtime/store.js';
import type { OutboxItem } from '../src/runtime/types.js';
import { loadRuntimeConfig } from '../src/runtime/config.js';
import { Store } from '../src/server/store.js';
import { Hub } from '../src/server/hub.js';
import { ServerRuntime } from '../src/server/runtime.js';

function setup(db: DatabaseSync) {
  const store = new RuntimeStore(db);
  store.upsertScope({ scopeKey: 'one', deviceId: 'device', projectId: 'project', enabled: true,
    allowWrites: false, allowExecution: false, allowGit: false, worktreeOnly: true, createdAt: 0, updatedAt: 0 });
  return store;
}
function fixture(t: { after: (fn: () => void) => void }) {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close()); return { store: setup(db), db };
}
function enqueue(store: RuntimeStore, now = 1000, overrides: Partial<Pick<OutboxItem, 'channel' | 'dedupeKey' | 'kind' | 'payload'>> = {}) {
  return store.enqueueOutbox({ scopeKey: 'one', sessionId: null, channel: 'dashboard', kind: 'alert', dedupeKey: 'incident', payload: { text: 'build failed' }, ...overrides }, now);
}

test('outbox deduplication is durable for 48 hours and separates downstream channels', t => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'homeagent-runtime-outbox-'));
  const filename = path.join(directory, 'runtime.sqlite');
  let db = new DatabaseSync(filename), store = setup(db);
  t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
  const first = enqueue(store).item;
  db.close(); db = new DatabaseSync(filename); store = new RuntimeStore(db);
  assert.equal(enqueue(store, 1000 + OUTBOX_DEDUPE_MS - 1, { payload: { text: 'same incident, different wording' } }).item.id, first.id);
  assert.equal(enqueue(store, 1001, { channel: 'telegram' }).inserted, true);
  assert.equal(enqueue(store, 1000 + OUTBOX_DEDUPE_MS).inserted, true);
  assert.equal(enqueue(store, 2000, { dedupeKey: null }).inserted, true);
  assert.equal(enqueue(store, 2000, { dedupeKey: null }).inserted, true);
  assert.throws(() => store.enqueueOutbox({ ...first, scopeKey: 'one', sessionId: 'foreign' }), /does not belong/);
});

test('dashboard durable delivery marks sent once and failed sent observers never duplicate delivery', async t => {
  const { store } = fixture(t), item = enqueue(store).item;
  let observers = 0;
  const dispatcher = new OutboxDispatcher(store, { now: () => 1000, onSent: sent => { observers++; assert.equal(sent.status, 'sent'); throw new Error('UI disconnected'); } });
  await dispatcher.tick(); await dispatcher.tick();
  assert.equal(store.getOutbox(item.id)?.status, 'sent'); assert.equal(store.getOutbox(item.id)?.sentAt, 1000);
  assert.equal(observers, 1); assert.equal(store.recentAlerts('one', 1001).length, 1);
  assert.equal(store.recentAlerts('one', 1000 + OUTBOX_DEDUPE_MS).length, 0);
  await dispatcher.close();
});

test('runtime forwards dashboard notifications to configured phone channels once and waits for their own ACKs', async t => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'homeagent-runtime-phone-'));
  const db = path.join(directory, 'server.sqlite'), legacy = new Store(db), hub = new Hub(legacy);
  const runtime = new ServerRuntime(legacy, hub, loadRuntimeConfig({
    HOMEAGENT_WECOM_WEBHOOK: 'http://127.0.0.1/wecom',
    HOMEAGENT_TELEGRAM_TOKEN: '123:local_test_token', HOMEAGENT_TELEGRAM_CHAT_ID: 'test-chat',
  }, db));
  t.after(async () => {
    await runtime.close(); await hub.close(); legacy.close();
    assert.ok(path.resolve(directory).startsWith(path.resolve(os.tmpdir()) + path.sep));
    rmSync(directory, { recursive: true, force: true });
  });
  runtime.store.upsertScope({ scopeKey: 'one', deviceId: 'device', projectId: 'project', enabled: true,
    allowWrites: false, allowExecution: false, allowGit: false, worktreeOnly: true, createdAt: 0, updatedAt: 0 });
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const address = String(input); requests.push(address);
    return Response.json(address.includes('telegram') ? { ok: true } : { errcode: 0 });
  });
  const item = enqueue(runtime.store, Date.now(), { kind: 'approval_card', dedupeKey: 'review-this-action' }).item;
  await runtime.outbox.tick();
  assert.equal(runtime.store.getOutbox(item.id)?.status, 'sent');
  assert.equal(requests.length, 0);
  assert.deepEqual(runtime.store.listOutbox('one').filter(value => value.channel !== 'dashboard').map(value => value.status), ['queued', 'queued']);
  await runtime.outbox.tick(); await runtime.outbox.tick();
  assert.equal(requests.length, 2);
  assert.ok(runtime.store.listOutbox('one').every(value => value.status === 'sent'));
  assert.equal(enqueue(runtime.store, Date.now(), { kind: 'approval_card', dedupeKey: 'review-this-action' }).inserted, false);
  await runtime.outbox.tick(); assert.equal(requests.length, 2);
});

test('dashboard acknowledgement and WebPush fanout commit atomically and recover after fanout failure', async t => {
  const { store } = fixture(t), item = enqueue(store).item;
  let now = 1000, fanouts = 0;
  const dispatcher = new OutboxDispatcher(store, { now: () => now, onAcknowledged: acknowledged => {
    fanouts++;
    assert.equal(store.getOutbox(acknowledged.id)?.status, 'sent');
    if (fanouts === 1) throw new Error('simulated fanout persistence failure');
    if (acknowledged.channel === 'dashboard') store.enqueueOutbox({ scopeKey: acknowledged.scopeKey, sessionId: acknowledged.sessionId,
      channel: 'webpush', kind: acknowledged.kind, dedupeKey: acknowledged.dedupeKey, payload: acknowledged.payload }, now);
  } });
  await dispatcher.tick();
  assert.equal(store.getOutbox(item.id)?.status, 'queued', 'failed fanout rolls back the dashboard sent mark');
  assert.equal(store.listOutbox('one').filter(entry => entry.channel === 'webpush').length, 0);
  now = 2000; await dispatcher.tick();
  assert.equal(store.getOutbox(item.id)?.status, 'sent');
  assert.equal(store.listOutbox('one').filter(entry => entry.channel === 'webpush').length, 1);
  assert.equal(fanouts, 2);
  await dispatcher.close();
});

test('transient delivery failures back off without premature sent flags and eventually receive a real ACK', async t => {
  const { store } = fixture(t), item = enqueue(store).item;
  let now = 1000, attempts = 0;
  const dispatcher = new OutboxDispatcher(store, { now: () => now, deliver: async () => { attempts++; if (attempts < 3) throw new Error('No downstream ACK'); } });
  await dispatcher.tick();
  assert.equal(store.getOutbox(item.id)?.status, 'queued'); assert.equal(store.getOutbox(item.id)?.retryCount, 1);
  assert.equal(store.getOutbox(item.id)?.nextAttemptAt, 2000); assert.equal(store.getOutbox(item.id)?.sentAt, null);
  await dispatcher.tick(); assert.equal(attempts, 1);
  now = 2000; await dispatcher.tick(); assert.equal(store.getOutbox(item.id)?.nextAttemptAt, 4000);
  now = 3999; await dispatcher.tick(); assert.equal(attempts, 2);
  now = 4000; await dispatcher.tick(); assert.equal(store.getOutbox(item.id)?.status, 'sent'); assert.equal(attempts, 3);
  await dispatcher.close();
});

test('unconfigured webpush never reports success and exhausted deliveries remain dead', async t => {
  const { store } = fixture(t), item = enqueue(store, 1000, { channel: 'webpush' }).item;
  let now = 1000;
  const dispatcher = new OutboxDispatcher(store, { now: () => now });
  for (let attempt = 1; attempt <= OUTBOX_MAX_ATTEMPTS; attempt++) {
    await dispatcher.tick(); const current = store.getOutbox(item.id)!;
    assert.equal(current.retryCount, attempt); assert.equal(current.sentAt, null); now = current.nextAttemptAt;
  }
  assert.equal(store.getOutbox(item.id)?.status, 'dead'); assert.match(store.getOutbox(item.id)?.error ?? '', /not configured/);
  await dispatcher.tick(); assert.equal(store.getOutbox(item.id)?.retryCount, OUTBOX_MAX_ATTEMPTS);
  await dispatcher.close();
});

test('configured WebPush uses its dedicated adapter and only a positive adapter ACK marks sent', async t => {
  const { store } = fixture(t), item = enqueue(store, 1000, { channel: 'webpush' }).item;
  const dashboard = enqueue(store, 1000, { dedupeKey: 'dashboard-only' }).item;
  let now = 1000, pushes = 0;
  const dispatcher = new OutboxDispatcher(store, { now: () => now, webpushDeliver: async value => {
    assert.equal(value.channel, 'webpush'); pushes++;
    if (pushes === 1) throw new Error('Push service did not acknowledge');
  } });
  await dispatcher.tick(); assert.equal(store.getOutbox(item.id)?.status, 'queued');
  assert.equal(store.getOutbox(dashboard.id)?.status, 'sent'); assert.equal(pushes, 1);
  now = 2000; await dispatcher.tick(); assert.equal(store.getOutbox(item.id)?.status, 'sent'); assert.equal(pushes, 2);
  await dispatcher.close();
});

test('concurrent dispatchers and overlapping ticks claim an outbox item only once', async t => {
  const { store, db } = fixture(t), item = enqueue(store).item;
  let release!: () => void, deliveries = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const deliver = async () => { deliveries++; await gate; };
  const one = new OutboxDispatcher(store, { now: () => 1000, deliver });
  const two = new OutboxDispatcher(new RuntimeStore(db), { now: () => 1000, deliver });
  const first = one.tick(); assert.equal(one.tick(), first); const second = two.tick();
  assert.equal(store.getOutbox(item.id)?.status, 'sending'); assert.equal(deliveries, 1);
  release(); await Promise.all([first, second]); assert.equal(deliveries, 1); assert.equal(store.getOutbox(item.id)?.status, 'sent');
  await Promise.all([one.close(), two.close()]);
});

test('Telegram needs ok:true and requests keep token destinations fixed with redirect rejection and deadlines', async t => {
  const { store } = fixture(t), item = enqueue(store, 1000, { channel: 'telegram', payload: { text: 'hello', chat_id: 'model-chosen-destination' } }).item;
  let now = 1000, calls = 0;
  t.mock.method(globalThis, 'fetch', async (address: string, init: RequestInit) => {
    calls++; assert.equal(address, 'https://api.telegram.org/bot123:private_token/sendMessage');
    assert.equal(init.redirect, 'error'); assert.equal(init.credentials, 'omit'); assert.ok(init.signal instanceof AbortSignal);
    assert.equal(JSON.parse(init.body as string).chat_id, 'admin-chat');
    return new Response(JSON.stringify(calls === 1 ? { ok: false, description: 'blocked' } : { ok: true, result: { message_id: 1 } }), { status: 200 });
  });
  const dispatcher = new OutboxDispatcher(store, { now: () => now, telegramToken: '123:private_token', telegramChatId: 'admin-chat' });
  await dispatcher.tick(); assert.equal(store.getOutbox(item.id)?.status, 'queued'); assert.equal(store.getOutbox(item.id)?.sentAt, null);
  now = 2000; await dispatcher.tick(); assert.equal(store.getOutbox(item.id)?.status, 'sent'); assert.equal(calls, 2);
  await dispatcher.close();
});

test('WeCom HTTP success requires numeric errcode:0; malformed and oversized acknowledgements retry', async t => {
  const { store } = fixture(t), item = enqueue(store, 1000, { channel: 'wecom' }).item;
  let now = 1000, calls = 0;
  const responses = [new Response('{"errcode":"0"}'), new Response('not JSON'), new Response('x'.repeat(65537)), new Response('{"errcode":0}')];
  t.mock.method(globalThis, 'fetch', async (_address: string, init: RequestInit) => {
    assert.equal(JSON.parse(init.body as string).msgtype, 'text'); return responses[calls++]!;
  });
  const dispatcher = new OutboxDispatcher(store, { now: () => now, wecomWebhook: 'https://example.com/hook?key=private' });
  for (let i = 0; i < 3; i++) {
    await dispatcher.tick(); assert.equal(store.getOutbox(item.id)?.status, 'queued'); assert.equal(store.getOutbox(item.id)?.sentAt, null);
    now = store.getOutbox(item.id)!.nextAttemptAt;
  }
  await dispatcher.tick(); assert.equal(store.getOutbox(item.id)?.status, 'sent'); assert.equal(calls, 4); await dispatcher.close();
});

test('delivery redirects never follow administrator webhook credentials to another destination', async t => {
  const { store } = fixture(t); let forwarded = 0;
  const server = createServer((req, response) => {
    if (req.url?.startsWith('/redirect')) { response.writeHead(302, { location: '/credential-sink' }); response.end(); }
    else { forwarded++; response.end('{"errcode":0}'); }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const webhook = `http://127.0.0.1:${address.port}/redirect?key=private`;
  const item = enqueue(store, 1000, { channel: 'wecom' }).item;
  const dispatcher = new OutboxDispatcher(store, { now: () => 1000, wecomWebhook: webhook });
  await dispatcher.tick();
  assert.equal(forwarded, 0); assert.equal(store.getOutbox(item.id)?.status, 'queued');
  assert.doesNotMatch(store.getOutbox(item.id)?.error ?? '', /private|127\.0\.0\.1/);
  await dispatcher.close();
});

test('recovered ambiguous sends consume retry budget and retry with an uncertainty diagnostic', async t => {
  const { store } = fixture(t), item = enqueue(store).item;
  store.updateOutbox({ ...item, status: 'sending', retryCount: 2 }); store.recoverInterrupted();
  assert.equal(store.getOutbox(item.id)?.retryCount, 3); assert.match(store.getOutbox(item.id)?.error ?? '', /uncertain/);
  let attempts = 0;
  const dispatcher = new OutboxDispatcher(store, { now: () => Date.now(), deliver: async () => { attempts++; } });
  await dispatcher.tick(); assert.equal(attempts, 1); assert.equal(store.getOutbox(item.id)?.status, 'sent');
  await dispatcher.close();
  const exhausted = enqueue(store, Date.now(), { dedupeKey: 'exhausted' }).item;
  store.updateOutbox({ ...exhausted, status: 'sending', retryCount: OUTBOX_MAX_ATTEMPTS - 1 }); store.recoverInterrupted();
  assert.equal(store.getOutbox(exhausted.id)?.status, 'dead');
});

test('a stale failed delivery cannot requeue a newer acknowledged attempt after recovery', async t => {
  const { store } = fixture(t), item = enqueue(store).item;
  let reject!: (error: Error) => void;
  const old = new OutboxDispatcher(store, { now: () => 1000, deliver: () => new Promise((_resolve, failure) => { reject = failure; }) });
  const pending = old.tick();
  store.recoverInterrupted();
  const current = new OutboxDispatcher(store, { deliver: async () => {} });
  await current.tick(); const sent = store.getOutbox(item.id)!; assert.equal(sent.status, 'sent');
  reject(new Error('Old request lost its ACK')); await pending;
  assert.deepEqual(store.getOutbox(item.id), sent, 'stale failure must not rewind retry count or clear sentAt');
  await Promise.all([old.close(), current.close()]);
});

test('a stale successful delivery cannot acknowledge or fan out a newer attempt twice', async t => {
  const { store } = fixture(t), item = enqueue(store).item;
  let release!: () => void, acknowledgements = 0;
  const acknowledged = () => { acknowledgements++; };
  const old = new OutboxDispatcher(store, { now: () => 1000, onAcknowledged: acknowledged,
    deliver: () => new Promise(resolve => { release = resolve; }) });
  const pending = old.tick(); store.recoverInterrupted();
  const current = new OutboxDispatcher(store, { onAcknowledged: acknowledged, deliver: async () => {} });
  await current.tick(); const sent = store.getOutbox(item.id)!;
  release(); await pending;
  assert.equal(acknowledgements, 1); assert.deepEqual(store.getOutbox(item.id), sent);
  await Promise.all([old.close(), current.close()]);
});

test('acknowledged outbox records cannot be reset for delivery or lose their retry history', t => {
  const { store } = fixture(t), item = enqueue(store).item;
  store.updateOutbox({ ...item, status: 'sent', sentAt: 2000, retryCount: 1 });
  assert.throws(() => store.updateOutbox({ ...item, status: 'queued' }), /terminal|retry count/);
  assert.equal(store.getOutbox(item.id)?.status, 'sent');
});
