import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createECDH, createPublicKey, randomBytes, randomUUID, verify } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import https from 'node:https';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import express, { type ErrorRequestHandler } from 'express';
import { OutboxDispatcher } from '../src/runtime/outbox.js';
import { RuntimeStore } from '../src/runtime/store.js';
import type { OutboxItem } from '../src/runtime/types.js';
import { WebPushService, installPushRoutes, type WebPushSend } from '../src/server/push.js';
import { BrowserAuth } from '../src/server/security.js';
import { Store, hash, type BrowserSession } from '../src/server/store.js';
import { AppError } from '../src/shared/protocol.js';
import { fixture, freePort } from './helpers.js';

const publicUrl = 'https://homeagent.example';
function browserSubscription(address = `https://fcm.googleapis.com/fcm/send/${randomUUID()}`) {
  const curve = createECDH('prime256v1'); curve.generateKeys();
  return { curve, value: { endpoint: address, expirationTime: null,
    keys: { p256dh: curve.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') } } };
}
function item(): OutboxItem {
  return { id: randomUUID(), scopeKey: 'private-project', sessionId: 'runtime-session', channel: 'webpush', kind: 'approval_card',
    dedupeKey: null, payload: { text: 'secret-tool-output', diff: 'secret-diff', apiKey: 'secret-credential' }, status: 'queued',
    retryCount: 0, nextAttemptAt: 0, createdAt: Date.now(), sentAt: null, error: null };
}
async function setup(t: TestContext, send?: WebPushSend) {
  const f = await fixture(), store = new Store(path.join(f.directory, 'push.sqlite'));
  const session: BrowserSession = { id: 'admin-session', csrf: 'csrf-test', expires: Date.now() + 3600000 };
  store.put('sessions', session.id, session);
  t.after(async () => { store.close(); await f.cleanup(); });
  return { store, session, service: new WebPushService(store, publicUrl, { send }) };
}

test('WebPush persists one matching VAPID pair and exposes only its public key', async t => {
  const { store, service } = await setup(t);
  const config = service.config();
  assert.equal(config.enabled, true);
  assert.equal(Buffer.from(config.publicKey!, 'base64url').length, 65);
  assert.deepEqual(new WebPushService(store, publicUrl).config(), config);
  assert.deepEqual(Object.keys(config).sort(), ['enabled', 'publicKey']);
  assert.deepEqual(new WebPushService(store, 'http://localhost:3210').config(), { enabled: false });
  const saved = store.get<{ publicKey: string; privateKey: string }>('settings', 'webpush_vapid_v1')!;
  const curve = createECDH('prime256v1'); curve.setPrivateKey(Buffer.from(saved.privateKey, 'base64url'));
  assert.equal(curve.getPublicKey().toString('base64url'), config.publicKey);
  store.put('settings', 'webpush_vapid_v1', { ...saved, privateKey: randomBytes(32).toString('base64url') });
  assert.throws(() => new WebPushService(store, publicUrl), /administrator recovery/);
});

test('WebPush accepts only actual browser HTTPS providers and rejects SSRF destinations', async t => {
  const { service, session } = await setup(t);
  for (const address of [
    'http://fcm.googleapis.com/fcm/send/token', 'https://127.0.0.1/token', 'https://[::1]/token',
    'https://192.168.1.1/token', 'https://169.254.169.254/latest/meta-data/', 'https://10.0.0.1/token',
    'https://example.com/push', 'https://fcm.googleapis.com.attacker.example/token', 'https://push.services.mozilla.com.attacker.example/token',
    'https://notpush.services.mozilla.com/token', 'https://notifynotify.windows.com/token',
    'https://user:secret@fcm.googleapis.com/token', 'https://fcm.googleapis.com:8443/token',
    'https://fcm.googleapis.com/token#secret', 'https://fcm.googleapis.com\\@127.0.0.1/token',
    'https://fcm.googleapis.com/ token', 'https://fcm.googleapis.com/token\n',
  ]) {
    const input = browserSubscription().value; input.endpoint = address;
    assert.throws(() => service.subscribe(input, session.id), (error: unknown) => error instanceof AppError && error.code === 'invalid_push_subscription' && !error.message.includes(address), address);
  }
  for (const address of [
    'https://fcm.googleapis.com/fcm/send/token', 'https://updates.push.services.mozilla.com/wpush/v2/token',
    'https://updates-autopush.push.services.mozilla.com/wpush/v2/token', 'https://web.push.apple.com/Qtoken',
    'https://wns2-by3p.notify.windows.com/?token=secret',
  ]) assert.deepEqual(service.subscribe(browserSubscription(address).value, session.id), { subscribed: true });
  assert.equal(service.hasSubscriptions(), true);
});

test('WebPush validates the P-256 point, auth secret and expiry before persisting a subscription', async t => {
  const { service, session, store } = await setup(t), valid = browserSubscription().value;
  const invalid = [
    {}, { endpoint: valid.endpoint }, { ...valid, keys: null },
    { ...valid, keys: { ...valid.keys, p256dh: randomBytes(65).toString('base64url') } },
    { ...valid, keys: { ...valid.keys, p256dh: Buffer.concat([Buffer.from([4]), Buffer.alloc(64)]).toString('base64url') } },
    { ...valid, keys: { ...valid.keys, p256dh: randomBytes(33).toString('base64url') } },
    { ...valid, keys: { ...valid.keys, auth: randomBytes(15).toString('base64url') } },
    { ...valid, keys: { ...valid.keys, auth: valid.keys.auth + '!' } },
    { ...valid, expirationTime: 0 }, { ...valid, expirationTime: 'forever' }, { ...valid, expirationTime: Infinity },
  ];
  for (const input of invalid) assert.throws(() => service.subscribe(input, session.id), AppError);
  assert.equal(store.all('webpush_subscriptions').length, 0);
  assert.throws(() => service.subscribe(valid, 'unknown-session'), (error: unknown) => error instanceof AppError && error.status === 401);
  assert.deepEqual(service.subscribe(valid, session.id), { subscribed: true });
  const session2 = { ...session, id: 'second-admin-session' }; store.put('sessions', session2.id, session2);
  assert.throws(() => service.unsubscribe(valid.endpoint, session2.id), (error: unknown) => error instanceof AppError && error.status === 403);
  assert.throws(() => service.subscribe({ ...valid, keys: browserSubscription().value.keys }, session2.id), (error: unknown) => error instanceof AppError && error.status === 409);
  // The same browser can prove possession of its keys after logging in again.
  service.subscribe(valid, session2.id);
  assert.deepEqual(service.unsubscribe(valid.endpoint, session2.id), { subscribed: false });
  assert.equal(service.hasSubscriptions(), false);
});

test('WebPush bounds subscription storage and permits updating an existing browser at capacity', async t => {
  const { service, session, store } = await setup(t), first = browserSubscription().value;
  service.subscribe(first, session.id);
  for (let index = 1; index < 32; index++) service.subscribe(browserSubscription().value, session.id);
  assert.throws(() => service.subscribe(browserSubscription().value, session.id), /limit/);
  service.subscribe(first, session.id);
  assert.equal(store.all('webpush_subscriptions').length, 32);
  store.put('sessions', session.id, { ...session, expires: Date.now() - 1 });
  assert.throws(() => service.subscribe(first, session.id), (error: unknown) => error instanceof AppError && error.status === 401);
});

test('WebPush requires a positive ACK, sends minimal notifications and deduplicates after service restart', async t => {
  const deliveries: { endpoint: string; payload: string; options: Parameters<WebPushSend>[2] }[] = [];
  const send: WebPushSend = async (target, payload, options) => { deliveries.push({ endpoint: target.endpoint, payload, options }); return { statusCode: 201 }; };
  const { service, session, store } = await setup(t, send), target = browserSubscription().value, notification = item();
  await assert.rejects(service.deliver(notification), /no active browser/);
  service.subscribe(target, session.id);
  await service.deliver(notification);
  await service.deliver(notification);
  await new WebPushService(store, publicUrl, { send }).deliver(notification);
  assert.equal(deliveries.length, 1);
  const sent = deliveries[0]!;
  for (const secret of ['secret-tool-output', 'secret-diff', 'secret-credential', 'private-project', 'runtime-session']) assert.ok(!sent.payload.includes(secret));
  assert.equal(JSON.parse(sent.payload).url, '/#workspaces');
  assert.match(JSON.parse(sent.payload).tag, /^homeagent-[a-f0-9]{64}$/);
  assert.equal(sent.options.contentEncoding, 'aes128gcm');
  assert.equal(sent.options.TTL, 3600);
  assert.equal(sent.options.timeout, 10000);
  assert.equal(sent.options.vapidDetails?.publicKey, service.config().publicKey);
  assert.equal(sent.options.vapidDetails?.subject, publicUrl);
});

test('WebPush partial delivery retries only unacknowledged browsers and persists progress', async t => {
  const first = browserSubscription().value, second = browserSubscription().value, calls = new Map<string, number>();
  const send: WebPushSend = async target => {
    const count = (calls.get(target.endpoint) ?? 0) + 1; calls.set(target.endpoint, count);
    if (target.endpoint === second.endpoint && count === 1) throw Object.assign(new Error(`secret ${target.endpoint} ${target.keys.auth}`), { statusCode: 503, body: 'secret-error-body' });
    return { statusCode: 201 };
  };
  const { service, session, store } = await setup(t, send), notification = item();
  service.subscribe(first, session.id); service.subscribe(second, session.id);
  await assert.rejects(service.deliver(notification), (error: unknown) => error instanceof Error && /retry pending/.test(error.message) && !error.message.includes('secret') && !error.message.includes('https:'));
  await new WebPushService(store, publicUrl, { send }).deliver(notification);
  assert.equal(calls.get(first.endpoint), 1); assert.equal(calls.get(second.endpoint), 2);
});

test('WebPush keeps partial ACKs for a queued outbox item through an outage longer than receipt retention', async t => {
  const first = browserSubscription().value, second = browserSubscription().value, calls = new Map<string, number>();
  const send: WebPushSend = async target => {
    const count = (calls.get(target.endpoint) ?? 0) + 1; calls.set(target.endpoint, count);
    return { statusCode: target.endpoint === second.endpoint && count === 1 ? 503 : 201 };
  };
  const { service, session, store } = await setup(t, send), runtime = new RuntimeStore(store.db);
  runtime.upsertScope({ scopeKey: 'one', deviceId: 'device', projectId: 'project', enabled: true,
    allowWrites: false, allowExecution: false, allowGit: false, worktreeOnly: true, createdAt: 0, updatedAt: 0 });
  const notification = runtime.enqueueOutbox({ scopeKey: 'one', sessionId: null, channel: 'webpush', kind: 'alert', dedupeKey: null, payload: {} }).item;
  service.subscribe(first, session.id); service.subscribe(second, session.id);
  await assert.rejects(service.deliver(notification), /retry pending/);
  store.db.prepare("UPDATE records SET data=json_set(data,'$.ackAt',?) WHERE bucket='webpush_receipts'").run(Date.now() - 8 * 86400000);
  await new WebPushService(store, publicUrl, { send }).deliver(notification);
  assert.equal(calls.get(first.endpoint), 1); assert.equal(calls.get(second.endpoint), 2);
});

test('WebPush removes 404/410 browsers but never treats expiry as a positive delivery ACK', async t => {
  const first = browserSubscription().value, second = browserSubscription().value, calls = new Map<string, number>();
  const send: WebPushSend = async target => {
    const count = (calls.get(target.endpoint) ?? 0) + 1; calls.set(target.endpoint, count);
    if (target.endpoint === first.endpoint) return { statusCode: 201 };
    throw Object.assign(new Error('private-endpoint-and-response'), { statusCode: count === 1 ? 503 : 410 });
  };
  const { service, session, store } = await setup(t, send), notification = item();
  service.subscribe(first, session.id); service.subscribe(second, session.id);
  await assert.rejects(service.deliver(notification), /retry pending/);
  await service.deliver(notification);
  assert.equal(calls.get(first.endpoint), 1); assert.equal(calls.get(second.endpoint), 2);
  assert.equal(store.all('webpush_subscriptions').length, 1);
  service.unsubscribe(first.endpoint, session.id);
  service.subscribe(second, session.id);
  const expiredOnly = new WebPushService(store, publicUrl, { send: async () => ({ statusCode: 404 }) });
  await assert.rejects(expiredOnly.deliver(item()), /no positive/);
  assert.equal(expiredOnly.hasSubscriptions(), false);
});

test('WebPush never records non-2xx or missing status as success and serializes concurrent sends', async t => {
  let calls = 0;
  const { service, session } = await setup(t, async () => { calls++; return { statusCode: [302, 400, 429, 500, undefined, 204][calls - 1] as number }; });
  service.subscribe(browserSubscription().value, session.id);
  const notification = item();
  for (let attempt = 0; attempt < 5; attempt++) await assert.rejects(service.deliver(notification), /retry pending/);
  await Promise.all([service.deliver(notification), service.deliver(notification), service.deliver(notification)]);
  assert.equal(calls, 6);
  await service.deliver(notification); assert.equal(calls, 6);
});

test('a rejected push request cannot claim a positive ACK through an error status field', async t => {
  const { service, session, store } = await setup(t, async () => { throw Object.assign(new Error('no completed request'), { statusCode: 201 }); });
  service.subscribe(browserSubscription().value, session.id);
  await assert.rejects(service.deliver(item()), /retry pending/);
  assert.equal(store.all('webpush_receipts').length, 0);
});

test('an expired WebPush registration cannot block a new browser at the same endpoint', async t => {
  let now = Date.now(); t.mock.method(Date, 'now', () => now);
  const { service, session, store } = await setup(t, async () => ({ statusCode: 201 }));
  const old = { ...browserSubscription().value, expirationTime: now + 10 };
  service.subscribe(old, session.id);
  const nextSession = { ...session, id: 'new-browser-session' };
  store.put('sessions', nextSession.id, nextSession);
  now += 10;
  assert.deepEqual(service.subscribe(browserSubscription(old.endpoint).value, nextSession.id), { subscribed: true });
  assert.equal(store.all('webpush_subscriptions').length, 1);
});

test('a delayed 410 cannot remove a subscription registered again with the same keys', async t => {
  t.mock.method(Date, 'now', () => 1_900_000_000_000);
  let release!: (response: { statusCode: number }) => void, calls = 0;
  const { service, session, store } = await setup(t, async () => {
    calls++;
    return calls === 1 ? new Promise(resolve => { release = resolve; }) : { statusCode: 201 };
  });
  const target = browserSubscription().value, notification = item();
  service.subscribe(target, session.id);
  const pending = service.deliver(notification);
  service.subscribe({ ...target, expirationTime: Date.now() + 3600000 }, session.id);
  release({ statusCode: 410 });
  await assert.rejects(pending, /retry pending/);
  assert.equal(service.hasSubscriptions(), true);
  await service.deliver(notification);
  assert.equal(calls, 2);
  assert.equal(store.all('webpush_receipts').length, 1);
});

test('WebPush rechecks later browsers after an earlier request waits', async t => {
  for (const change of ['unsubscribe', 'expire', 'rotate'] as const) {
    await t.test(change, async t => {
      let now = Date.now(); t.mock.method(Date, 'now', () => now);
      let release!: (response: { statusCode: number }) => void;
      // Store enumerates records by endpoint hash, not registration order.
      const ordered = [browserSubscription().value, browserSubscription().value]
        .sort((left, right) => hash(left.endpoint).localeCompare(hash(right.endpoint)));
      const first = ordered[0]!, second = { ...ordered[1]!, expirationTime: change === 'expire' ? now + 10 : null };
      const calls: string[] = [];
      const { service, session } = await setup(t, async target => {
        calls.push(target.keys.p256dh);
        return calls.length === 1 ? new Promise(resolve => { release = resolve; }) : { statusCode: 201 };
      });
      service.subscribe(first, session.id); service.subscribe(second, session.id);
      const notification = item(), pending = service.deliver(notification);
      const replacement = browserSubscription(second.endpoint).value;
      if (change === 'unsubscribe') service.unsubscribe(second.endpoint, session.id);
      else if (change === 'expire') now += 10;
      else service.subscribe(replacement, session.id);
      release({ statusCode: 201 });
      if (change === 'rotate') {
        await assert.rejects(pending, /retry pending/);
        assert.deepEqual(calls, [first.keys.p256dh], 'the superseded encryption keys must never be sent');
        await service.deliver(notification);
        assert.deepEqual(calls, [first.keys.p256dh, replacement.keys.p256dh]);
      } else {
        await pending;
        assert.deepEqual(calls, [first.keys.p256dh], 'a removed or expired browser must never be sent');
      }
    });
  }
});

test('a partial WebPush ACK survives a database reopen when the remaining subscriptions expire', async t => {
  let now = Date.now(); t.mock.method(Date, 'now', () => now);
  const f = await fixture(), filename = path.join(f.directory, 'restart-push.sqlite');
  let store = new Store(filename);
  t.after(async () => { store.close(); await f.cleanup(); });
  const session = { id: 'admin', csrf: 'csrf', expires: now + 3600000 };
  store.put('sessions', session.id, session);
  let runtime = new RuntimeStore(store.db);
  runtime.upsertScope({ scopeKey: 'one', deviceId: 'device', projectId: 'project', enabled: true,
    allowWrites: false, allowExecution: false, allowGit: false, worktreeOnly: true, createdAt: now, updatedAt: now });
  const notification = runtime.enqueueOutbox({ scopeKey: 'one', sessionId: null, channel: 'webpush', kind: 'alert', dedupeKey: null, payload: {} }).item;
  const first = browserSubscription().value, second = { ...browserSubscription().value, expirationTime: now + 10 };
  const calls: string[] = [];
  const send: WebPushSend = async target => { calls.push(target.endpoint); return { statusCode: target.endpoint === first.endpoint ? 201 : 503 }; };
  let service = new WebPushService(store, publicUrl, { send });
  service.subscribe(first, session.id); service.subscribe(second, session.id);
  let dispatcher = new OutboxDispatcher(runtime, { now: () => now, webpushDeliver: value => service.deliver(value) });
  await dispatcher.tick(); await dispatcher.close();
  assert.equal(runtime.getOutbox(notification.id)?.status, 'queued');
  service.unsubscribe(first.endpoint, session.id);
  store.close(); now += 8 * 86400000;
  store = new Store(filename); runtime = new RuntimeStore(store.db); runtime.recoverInterrupted();
  service = new WebPushService(store, publicUrl, { send });
  dispatcher = new OutboxDispatcher(runtime, { now: () => now, webpushDeliver: value => service.deliver(value) });
  await dispatcher.tick(); await dispatcher.close();
  assert.equal(runtime.getOutbox(notification.id)?.status, 'sent', 'the durable positive ACK remains sufficient after other targets disappear');
  assert.equal(calls.length, 2, 'recovery must not send to an expired target or duplicate the acknowledged one');
});

test('a recovered WebPush attempt ignores an older 410 after the new attempt is acknowledged', async t => {
  let release!: (response: { statusCode: number }) => void;
  const { store, service: oldService, session } = await setup(t, () => new Promise(resolve => { release = resolve; }));
  const runtime = new RuntimeStore(store.db);
  runtime.upsertScope({ scopeKey: 'one', deviceId: 'device', projectId: 'project', enabled: true,
    allowWrites: false, allowExecution: false, allowGit: false, worktreeOnly: true, createdAt: 0, updatedAt: 0 });
  oldService.subscribe(browserSubscription().value, session.id);
  const notification = runtime.enqueueOutbox({ scopeKey: 'one', sessionId: null, channel: 'webpush', kind: 'alert', dedupeKey: null, payload: {} }).item;
  const old = new OutboxDispatcher(runtime, { webpushDeliver: value => oldService.deliver(value) });
  const pending = old.tick(); runtime.recoverInterrupted();
  const currentService = new WebPushService(store, publicUrl, { send: async () => ({ statusCode: 201 }) });
  const current = new OutboxDispatcher(runtime, { webpushDeliver: value => currentService.deliver(value) });
  await current.tick(); const sent = runtime.getOutbox(notification.id)!;
  release({ statusCode: 410 }); await pending;
  await Promise.all([old.close(), current.close()]);
  assert.equal(sent.status, 'sent');
  assert.deepEqual(runtime.getOutbox(notification.id), sent);
  assert.equal(currentService.hasSubscriptions(), true, 'the old failure cannot remove a browser that has since acknowledged');
});

test('one WebPush service can retry a recovered item while its previous callback is still pending', async t => {
  let release!: (response: { statusCode: number }) => void, calls = 0;
  const { store, service, session } = await setup(t, async () => {
    calls++;
    return calls === 1 ? new Promise(resolve => { release = resolve; }) : { statusCode: 201 };
  });
  const runtime = new RuntimeStore(store.db);
  runtime.upsertScope({ scopeKey: 'one', deviceId: 'device', projectId: 'project', enabled: true,
    allowWrites: false, allowExecution: false, allowGit: false, worktreeOnly: true, createdAt: 0, updatedAt: 0 });
  service.subscribe(browserSubscription().value, session.id);
  const notification = runtime.enqueueOutbox({ scopeKey: 'one', sessionId: null, channel: 'webpush', kind: 'alert', dedupeKey: null, payload: {} }).item;
  const old = new OutboxDispatcher(runtime, { webpushDeliver: value => service.deliver(value) });
  const current = new OutboxDispatcher(runtime, { webpushDeliver: value => service.deliver(value) });
  const pending = old.tick(); runtime.recoverInterrupted();
  const retry = current.tick();
  const callsBeforeOldCallback = calls;
  release({ statusCode: 201 });
  await Promise.all([pending, retry]);
  await Promise.all([old.close(), current.close()]);
  assert.equal(callsBeforeOldCallback, 2, 'the new retry cannot reuse the obsolete in-flight promise');
  assert.equal(runtime.getOutbox(notification.id)?.status, 'sent');
  assert.equal(store.all('webpush_receipts').length, 1);
});

test('the default WebPush transport actually encrypts the payload and signs a verifiable VAPID JWT', async t => {
  const target = browserSubscription(), writes: Buffer[] = [];
  let requestOptions: https.RequestOptions | undefined;
  t.mock.method(https, 'request', (options: https.RequestOptions, callback: (response: EventEmitter & { statusCode: number; headers: object }) => void) => {
    requestOptions = options;
    const request = new EventEmitter() as EventEmitter & { write: (chunk: Buffer) => void; end: () => void; destroy: () => void };
    request.write = chunk => { writes.push(chunk); };
    request.destroy = () => {};
    request.end = () => queueMicrotask(() => {
      const response = Object.assign(new EventEmitter(), { statusCode: 201, headers: {} });
      callback(response); response.emit('data', Buffer.from('')); response.emit('end');
    });
    return request;
  });
  const { service, session } = await setup(t);
  service.subscribe(target.value, session.id);
  await service.deliver(item());
  assert.equal(requestOptions?.hostname, 'fcm.googleapis.com');
  assert.equal(requestOptions?.method, 'POST');
  const headers = requestOptions!.headers as Record<string, string>;
  assert.equal(headers['Content-Encoding'], 'aes128gcm');
  assert.equal(headers.TTL, 3600);
  const encrypted = Buffer.concat(writes);
  assert.ok(!encrypted.includes(Buffer.from('HomeAgent')));
  const ece = createRequire(import.meta.url)('http_ece') as { decrypt: (data: Buffer, options: object) => Buffer };
  const decrypted = JSON.parse(ece.decrypt(encrypted, { version: 'aes128gcm', privateKey: target.curve, authSecret: target.value.keys.auth }).toString());
  assert.equal(decrypted.title, 'HomeAgent'); assert.equal(decrypted.url, '/#workspaces');
  const auth = /^vapid t=([^,]+), k=(.+)$/.exec(headers.Authorization)!;
  assert.ok(auth);
  const [encodedHeader, claims, signature] = auth[1]!.split('.'), publicKey = Buffer.from(auth[2]!, 'base64url');
  assert.deepEqual(JSON.parse(Buffer.from(encodedHeader!, 'base64url').toString()), { typ: 'JWT', alg: 'ES256' });
  assert.equal(JSON.parse(Buffer.from(claims!, 'base64url').toString()).aud, 'https://fcm.googleapis.com');
  const key = createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: publicKey.subarray(1, 33).toString('base64url'), y: publicKey.subarray(33).toString('base64url') } });
  assert.equal(verify('sha256', Buffer.from(`${encodedHeader}.${claims}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature!, 'base64url')), true);
});

test('push routes inherit real browser authentication, CSRF and origin checks without disclosing subscriptions', async t => {
  const { store, service } = await setup(t), port = await freePort(), base = `http://127.0.0.1:${port}`;
  const browser = new BrowserAuth(store, { host: '127.0.0.1', port, publicUrl: base, db: 'unused', password: 'strong-admin-password', sessionSecret: 's'.repeat(64), trustProxyHops: 0, retentionDays: 90 });
  const app = express(); app.use(express.json());
  app.post('/login', (req, res) => { browser.login(req, res, req.body.password); res.json({}); });
  app.use('/api', browser.requireSession);
  app.get('/api/session', (_req, res) => { res.json({ csrf: res.locals.session.csrf }); });
  installPushRoutes(app, service);
  app.use(((error, _req, res, _next) => { res.status(error instanceof AppError ? error.status : 500).json({ error: error.code, message: error.message }); }) as ErrorRequestHandler);
  const server = createServer(app);
  await new Promise<void>(resolve => server.listen(port, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  assert.equal((await fetch(base + '/api/runtime/push/config')).status, 401);
  const login = await fetch(base + '/login', { method: 'POST', headers: { origin: base, 'content-type': 'application/json' }, body: JSON.stringify({ password: 'strong-admin-password' }) });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!, session = await (await fetch(base + '/api/session', { headers: { cookie } })).json();
  const target = browserSubscription().value, body = JSON.stringify(target), address = base + '/api/runtime/push/subscriptions';
  assert.equal((await fetch(address, { method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json' }, body })).status, 403);
  const headers = { cookie, origin: base, 'content-type': 'application/json', 'x-csrf-token': session.csrf };
  assert.equal((await fetch(address, { method: 'POST', headers: { ...headers, origin: 'https://attacker.example' }, body })).status, 403);
  const accepted = await fetch(address, { method: 'POST', headers, body });
  assert.equal(accepted.status, 201); assert.deepEqual(await accepted.json(), { subscribed: true });
  const config = await fetch(base + '/api/runtime/push/config', { headers });
  assert.equal(config.headers.get('cache-control'), 'no-store');
  const exposed = await config.text();
  for (const secret of [target.endpoint, target.keys.auth, target.keys.p256dh, 'privateKey']) assert.ok(!exposed.includes(secret));
  const removed = await fetch(address, { method: 'DELETE', headers, body: JSON.stringify({ endpoint: target.endpoint }) });
  assert.equal(removed.status, 200); assert.deepEqual(await removed.json(), { subscribed: false });
});

test('the notification worker has no fetch cache and ignores hostile payload links or raw content', async () => {
  const source = await readFile(new URL('../public/sw.js', import.meta.url), 'utf8');
  const listeners = new Map<string, (event: object) => void>(), shown: { title: string; options: Record<string, any> }[] = [], opened: string[] = [];
  const worker = { location: { origin: publicUrl },
    addEventListener: (name: string, callback: (event: object) => void) => listeners.set(name, callback),
    registration: { showNotification: async (title: string, options: Record<string, any>) => { shown.push({ title, options }); } },
    clients: { matchAll: async () => [{ url: 'https://attacker.example/', navigate: async () => { throw new Error('must not navigate foreign origin'); } }], openWindow: async (url: string) => { opened.push(url); } },
  };
  runInNewContext(source, { self: worker, URL });
  assert.equal(listeners.has('fetch'), false);
  let pending: Promise<void> = Promise.resolve();
  listeners.get('push')!({ data: { json: () => ({ title: 'secret', body: 'secret-tool-output', url: 'https://attacker.example', tag: '<script>' }) }, waitUntil: (promise: Promise<void>) => { pending = promise; } });
  await pending;
  assert.equal(shown[0]!.title, 'HomeAgent');
  assert.ok(!shown[0]!.options.body.includes('secret'));
  assert.equal(shown[0]!.options.tag, 'homeagent-runtime');
  assert.equal(shown[0]!.options.data.url, '/#workspaces');
  listeners.get('notificationclick')!({ notification: { close() {}, data: { url: 'https://attacker.example' } }, waitUntil: (promise: Promise<void>) => { pending = promise; } });
  await pending;
  assert.deepEqual(opened, [publicUrl + '/#workspaces']);
  const manifest = JSON.parse(await readFile(new URL('../public/manifest.webmanifest', import.meta.url), 'utf8'));
  assert.equal(manifest.start_url, '/#workspaces'); assert.equal(manifest.scope, '/'); assert.equal(manifest.display, 'standalone');
  for (const icon of manifest.icons) assert.ok(icon.src.startsWith('/assets/'));
});

class Element {
  textContent = ''; className = ''; type = ''; disabled = false;
  children: Element[] = []; listeners = new Map<string, () => Promise<void>>();
  setAttribute() {} replaceChildren(...children: Element[]) { this.children = children; }
  addEventListener(name: string, listener: () => Promise<void>) { this.listeners.set(name, listener); }
  removeEventListener(name: string) { this.listeners.delete(name); }
}
async function controlsHarness({ supported = true, permission = 'default', failConfig = false } = {}) {
  const source = (await readFile(new URL('../public/push.js', import.meta.url), 'utf8')).replace(/^export /gm, '');
  const host = new Element(), calls: string[] = [], target = browserSubscription().value;
  const current = { endpoint: target.endpoint, toJSON: () => target, unsubscribe: async () => { calls.push('unsubscribe'); return true; } };
  const registration = { pushManager: { getSubscription: async () => null, subscribe: async () => { calls.push('subscribe'); return current; } } };
  const Notification = { permission, requestPermission: async () => { calls.push('permission'); Notification.permission = 'granted'; return 'granted'; } };
  const createControls = runInNewContext(source + '\ncreatePushControls;', {
    document: { getElementById: () => host, createElement: () => new Element() }, isSecureContext: supported, PushManager: class {}, Notification,
    navigator: { serviceWorker: { getRegistration: async () => null, register: async () => { calls.push('register'); return registration; }, ready: Promise.resolve(registration) } }, atob, Uint8Array,
  });
  const controls = createControls({ api: async (url: string, _body?: object, options?: { method: string }) => {
    calls.push(options?.method === 'DELETE' ? 'DELETE' : url.endsWith('/config') ? 'config' : 'POST');
    if (url.endsWith('/config')) { if (failConfig) throw new Error('missing backend'); return { enabled: true, publicKey: target.keys.p256dh }; }
    return {};
  } });
  await controls.refresh();
  return { host, calls, controls };
}

test('browser push controls request permission and register the worker only from an explicit click', async () => {
  const { host, calls, controls } = await controlsHarness();
  assert.deepEqual(calls, ['config']);
  const button = host.children[0]!;
  assert.equal(button.disabled, false);
  await button.listeners.get('click')!();
  assert.deepEqual(calls, ['config', 'permission', 'register', 'subscribe', 'POST']);
  assert.equal(button.textContent, '关闭浏览器通知');
  await button.listeners.get('click')!();
  assert.deepEqual(calls.slice(-2), ['DELETE', 'unsubscribe']);
  assert.equal(button.textContent, '启用浏览器通知');
  controls.destroy(); assert.equal(button.listeners.has('click'), false);
});

test('browser push controls fail safely for unsupported, denied and missing-backend states', async () => {
  for (const options of [{ supported: false }, { permission: 'denied' }, { failConfig: true }]) {
    const { host, calls } = await controlsHarness(options);
    assert.equal(host.children[0]!.disabled, true);
    assert.ok(host.children[1]!.textContent.length > 0);
    assert.ok(!calls.includes('permission')); assert.ok(!calls.includes('register')); assert.ok(!calls.includes('POST'));
    assert.ok(calls.length <= 1);
  }
});
