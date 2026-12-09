import { createECDH, ECDH, randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { Agent } from 'node:https';
import type { Express, Response } from 'express';
import webPush, { type PushSubscription, type RequestOptions, type VapidKeys } from 'web-push';
import { isPublicAddress } from '../runtime/credential-proxy.js';
import type { OutboxItem } from '../runtime/types.js';
import { AppError } from '../shared/protocol.js';
import { hash, type BrowserSession, type Store } from './store.js';
const { generateVAPIDKeys, sendNotification } = webPush;

const SUBSCRIPTIONS = 'webpush_subscriptions';
const RECEIPTS = 'webpush_receipts';
const VAPID_SETTING = 'webpush_vapid_v1';
const MAX_SUBSCRIPTIONS = 32;
const SOCKET_TIMEOUT_MS = 10000;
const REQUEST_TIMEOUT_MS = 15000;
const RECEIPT_RETENTION_MS = 7 * 86400000;

interface SubscriptionRecord {
  id: string; owner: 'admin'; sessionId: string; subscription: PushSubscription;
  revision: string; registrationId?: string; createdAt: number; updatedAt: number;
}
interface Receipt { id: string; itemId: string; subscriptionId: string; revision: string; ackAt: number; statusCode: number }
export type WebPushSend = (subscription: PushSubscription, payload: string, options: RequestOptions) => Promise<{ statusCode: number }>;

// Browser push providers only. Subdomain matching retains the separating dot and
// disallows ports, IP literals, credentials and redirects before any network I/O.
function pushHost(host: string): boolean {
  return host === 'fcm.googleapis.com' || host === 'web.push.apple.com' ||
    /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+push\.services\.mozilla\.com$/.test(host) ||
    /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+notify\.windows\.com$/.test(host);
}
function endpoint(value: unknown): string {
  const invalid = () => new AppError('invalid_push_subscription', 'A supported browser HTTPS push endpoint is required');
  if (typeof value !== 'string' || value.length > 4096 || /[\s\\\u0000-\u001f\u007f]/.test(value)) throw invalid();
  let url: URL;
  try { url = new URL(value); } catch { throw invalid(); }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.port || !pushHost(url.hostname)) throw invalid();
  return url.href;
}
function key(value: unknown, bytes: number): Buffer {
  if (typeof value !== 'string' || value.length > Math.ceil(bytes / 3) * 4 || !/^[A-Za-z0-9_-]+={0,2}$/.test(value)) {
    throw new AppError('invalid_push_subscription', 'Browser push encryption keys are invalid');
  }
  const decoded = Buffer.from(value, 'base64url');
  if (decoded.length !== bytes || decoded.toString('base64url') !== value.replace(/=+$/, '')) {
    throw new AppError('invalid_push_subscription', 'Browser push encryption keys are invalid');
  }
  return decoded;
}
function subscription(value: unknown): PushSubscription {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new AppError('invalid_push_subscription', 'A browser push subscription is required');
  const input = value as Record<string, unknown>, address = endpoint(input.endpoint);
  if (!input.keys || typeof input.keys !== 'object' || Array.isArray(input.keys)) throw new AppError('invalid_push_subscription', 'Browser push encryption keys are required');
  const keys = input.keys as Record<string, unknown>, publicKey = key(keys.p256dh, 65), auth = key(keys.auth, 16);
  try {
    if (publicKey[0] !== 4) throw new Error();
    ECDH.convertKey(publicKey, 'prime256v1', undefined, undefined, 'uncompressed');
  } catch { throw new AppError('invalid_push_subscription', 'The browser push P-256 public key is invalid'); }
  const expiration = input.expirationTime ?? null;
  if (expiration !== null && (typeof expiration !== 'number' || !Number.isSafeInteger(expiration) || expiration <= Date.now())) {
    throw new AppError('invalid_push_subscription', 'The browser push subscription has expired or has an invalid expiry');
  }
  return { endpoint: address, expirationTime: expiration as number | null, keys: { p256dh: publicKey.toString('base64url'), auth: auth.toString('base64url') } };
}
function statusCode(value: unknown): number | undefined {
  if (!value || typeof value !== 'object') return;
  const code = (value as { statusCode?: unknown }).statusCode;
  return typeof code === 'number' && Number.isInteger(code) && code >= 100 && code <= 599 ? code : undefined;
}

/** web-push encrypts the payload and uses https.request, which never follows a redirect. */
const send: WebPushSend = async (target, payload, options) => {
  const agent = new Agent({
    keepAlive: false,
    lookup: (hostname, lookupOptions, callback) => {
      // Pin only public DNS answers to the socket's TLS hostname. Even a poisoned
      // resolver cannot direct this request to a private service.
      void lookup(hostname, { all: true, family: lookupOptions.family }).then(addresses => {
        const allowed = addresses.filter(address => isPublicAddress(address.address));
        if (!pushHost(hostname) || !allowed.length) { callback(new Error('Push service DNS rejected'), '', 4); return; }
        if ((lookupOptions as { all?: boolean }).all) {
          const all = callback as unknown as (error: NodeJS.ErrnoException | null, addresses: { address: string; family: number }[]) => void;
          all(null, allowed);
        } else callback(null, allowed[0]!.address, allowed[0]!.family);
      }).catch(() => callback(new Error('Push service DNS failed'), '', 4));
    },
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      sendNotification(target, payload, { ...options, agent }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => { agent.destroy(); reject(new Error('Push service request timed out')); }, REQUEST_TIMEOUT_MS);
        timer.unref();
      }),
    ]);
  } finally { if (timer) clearTimeout(timer); agent.destroy(); }
};

/** Private endpoints/keys remain in Store; only the public VAPID key leaves the server. */
export class WebPushService {
  private readonly vapid: VapidKeys;
  private readonly subject: string;
  private readonly enabled: boolean;
  private readonly send: WebPushSend;
  private readonly active = new Map<string, Promise<void>>();

  constructor(private readonly store: Store, publicUrl: string, options: { send?: WebPushSend } = {}) {
    const origin = new URL(publicUrl);
    this.enabled = origin.protocol === 'https:' && !origin.username && !origin.password;
    this.subject = origin.origin;
    this.send = options.send ?? send;
    this.vapid = store.transaction(() => {
      const saved = store.get<VapidKeys>('settings', VAPID_SETTING);
      if (saved) {
        // A damaged keypair must never be silently replaced: doing so strands
        // all previously issued subscriptions after a restart.
        try {
          const privateKey = key(saved.privateKey, 32), publicKey = key(saved.publicKey, 65), curve = createECDH('prime256v1');
          curve.setPrivateKey(privateKey);
          if (!curve.getPublicKey().equals(publicKey)) throw new Error();
        } catch { throw new AppError('webpush_configuration', 'Stored WebPush signing keys need administrator recovery', 503); }
        return saved;
      }
      const generated = generateVAPIDKeys();
      store.put('settings', VAPID_SETTING, { ...generated, createdAt: Date.now() });
      return generated;
    });
  }

  config(): { enabled: boolean; publicKey?: string } { return this.enabled ? { enabled: true, publicKey: this.vapid.publicKey } : { enabled: false }; }

  private requireSession(id: string): void {
    const current = typeof id === 'string' ? this.store.get<BrowserSession>('sessions', id) : undefined;
    if (!current || current.id !== id || current.expires <= Date.now()) throw new AppError('login_required', 'Administrator login required', 401);
  }

  subscribe(value: object, sessionId: string): { subscribed: true } {
    this.requireSession(sessionId);
    if (!this.enabled) throw new AppError('webpush_https_required', 'WebPush requires an HTTPS public server URL', 503);
    const target = subscription(value), id = hash(target.endpoint), revision = hash(`${target.keys.p256dh}:${target.keys.auth}`);
    this.store.transaction(() => {
      const live = this.subscriptions(), current = live.find(value => value.id === id);
      if (current && current.sessionId !== sessionId && current.revision !== revision) {
        throw new AppError('push_subscription_conflict', 'This push endpoint belongs to a different browser subscription', 409);
      }
      if (!current && live.length >= MAX_SUBSCRIPTIONS) throw new AppError('push_subscription_limit', 'The administrator browser subscription limit has been reached', 409);
      const now = Date.now();
      this.store.put(SUBSCRIPTIONS, id, { id, owner: 'admin', sessionId, subscription: target, revision,
        registrationId: randomUUID(), createdAt: current?.createdAt ?? now, updatedAt: now } satisfies SubscriptionRecord);
    });
    return { subscribed: true };
  }

  unsubscribe(address: unknown, sessionId: string): { subscribed: false } {
    this.requireSession(sessionId);
    const id = hash(endpoint(address)), current = this.store.get<SubscriptionRecord>(SUBSCRIPTIONS, id);
    if (current && current.sessionId !== sessionId) throw new AppError('push_subscription_owner', 'Reconnect this browser subscription before disabling notifications', 403);
    this.store.delete(SUBSCRIPTIONS, id);
    return { subscribed: false };
  }

  private subscriptions(): SubscriptionRecord[] {
    const live: SubscriptionRecord[] = [];
    for (const value of this.store.all<SubscriptionRecord>(SUBSCRIPTIONS)) {
      try {
        const target = subscription(value.subscription);
        if (value.owner !== 'admin' || value.id !== hash(target.endpoint) || value.revision !== hash(`${target.keys.p256dh}:${target.keys.auth}`)) throw new Error();
        live.push({ ...value, subscription: target });
      } catch { if (typeof value?.id === 'string') this.store.delete(SUBSCRIPTIONS, value.id); }
    }
    return live;
  }

  hasSubscriptions(): boolean { return this.enabled && this.subscriptions().length > 0; }

  deliver(item: OutboxItem): Promise<void> {
    const attempt = `${item.id}:${item.retryCount}`, previous = this.active.get(attempt);
    if (previous) return previous;
    const active = this.deliverItem(item).finally(() => this.active.delete(attempt));
    this.active.set(attempt, active);
    return active;
  }

  private async deliverItem(item: OutboxItem): Promise<void> {
    if (!this.enabled) throw new Error('WebPush requires an HTTPS public server URL');
    if (item.channel !== 'webpush') throw new Error('WebPush requires a webpush outbox item');
    const targets = this.subscriptions();
    const hasOutbox = this.store.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='runtime_outbox'").get();
    const tracked = hasOutbox && this.store.db.prepare('SELECT 1 FROM runtime_outbox WHERE id=?').get(item.id);
    const requireAttempt = () => {
      if (!tracked) return;
      const current = this.store.db.prepare('SELECT status,retry_count FROM runtime_outbox WHERE id=?').get(item.id);
      if (current?.status !== item.status || current.retry_count !== item.retryCount) throw new Error('WebPush delivery attempt was superseded');
    };
    requireAttempt();
    if (hasOutbox) {
      // A server may be offline longer than the retention period between partial
      // attempts. Preserve all ACKs until their outbox item has settled.
      this.store.db.prepare(`DELETE FROM records WHERE bucket=? AND json_extract(data,'$.ackAt') < ?
        AND NOT EXISTS (SELECT 1 FROM runtime_outbox WHERE id=json_extract(records.data,'$.itemId') AND status IN ('queued','sending'))`)
        .run(RECEIPTS, Date.now() - RECEIPT_RETENTION_MS);
    }
    // Never place raw model text, tool output, patches or credentials on a lock screen.
    const body = item.kind === 'approval_card' ? '有一项操作等待你批准，请打开控制台核对。' : item.kind === 'alert' ? '有一项运行时提醒，请打开控制台查看。' : '有一项任务结果已更新，请打开控制台查看。';
    const payload = JSON.stringify({ title: 'HomeAgent', body, tag: `homeagent-${hash(item.id)}`, url: '/#workspaces' });
    const options: RequestOptions = { TTL: 3600, timeout: SOCKET_TIMEOUT_MS, contentEncoding: 'aes128gcm',
      urgency: item.kind === 'approval_card' ? 'high' : 'normal', topic: hash(item.id).slice(0, 32),
      vapidDetails: { subject: this.subject, publicKey: this.vapid.publicKey, privateKey: this.vapid.privateKey } };
    const receiptId = (target: SubscriptionRecord) => hash(`${item.id}:${target.id}:${target.revision}`);
    const acknowledged = (target: SubscriptionRecord) => {
      const receipt = this.store.get<Receipt>(RECEIPTS, receiptId(target));
      return !!receipt && receipt.statusCode >= 200 && receipt.statusCode <= 299;
    };
    for (const target of targets) {
      requireAttempt();
      // An earlier browser request may have waited while this one expired,
      // unsubscribed or registered new keys. Never send the old snapshot.
      const current = this.subscriptions().find(value => value.id === target.id);
      if (!current || current.revision !== target.revision || current.registrationId !== target.registrationId || acknowledged(target)) continue;
      const id = receiptId(target);
      let code: number | undefined, accepted = false;
      try { code = statusCode(await this.send(target.subscription, payload, options)); accepted = code !== undefined && code >= 200 && code <= 299; }
      catch (error) { code = statusCode(error); }
      this.store.transaction(() => {
        requireAttempt();
        if (accepted) {
          this.store.put(RECEIPTS, id, { id, itemId: item.id, subscriptionId: target.id, revision: target.revision, ackAt: Date.now(), statusCode: code! } satisfies Receipt);
        } else if (code === 404 || code === 410) {
          const current = this.store.get<SubscriptionRecord>(SUBSCRIPTIONS, target.id);
          // The key revision is stable for ACK dedupe; registration identity also
          // fences a same-key refresh, including registrations in the same millisecond.
          if (current?.revision === target.revision && current.registrationId === target.registrationId) this.store.delete(SUBSCRIPTIONS, target.id);
        }
      });
    }
    // Endpoint response bodies and exception messages contain capability URLs and
    // must never flow into the outbox error field, UI, audit or logs.
    if (this.subscriptions().some(target => !acknowledged(target))) throw new Error('WebPush delivery was not acknowledged by every active browser; retry pending');
    // An acknowledged browser can disappear before another browser is retried.
    // Its durable positive ACK still counts after a restart or local expiry.
    const accepted = this.store.db.prepare(`SELECT 1 FROM records WHERE bucket=? AND json_extract(data,'$.itemId')=?
      AND json_extract(data,'$.statusCode') BETWEEN 200 AND 299 LIMIT 1`).get(RECEIPTS, item.id);
    if (!accepted) throw new Error(targets.length ? 'WebPush received no positive browser push service acknowledgement' : 'WebPush has no active browser subscriptions');
  }
}

/** Install after BrowserAuth.requireSession, which also enforces origin and CSRF. */
export function installPushRoutes(app: Express, service: WebPushService): void {
  const sessionId = (res: Response): string => {
    const session = res.locals.session as BrowserSession | undefined;
    if (!session?.id || !(session.expires > Date.now())) throw new AppError('login_required', 'Administrator login required', 401);
    res.set('Cache-Control', 'no-store');
    return session.id;
  };
  app.get('/api/runtime/push/config', (_req, res) => { sessionId(res); res.json(service.config()); });
  app.post('/api/runtime/push/subscriptions', (req, res) => { res.status(201).json(service.subscribe(req.body, sessionId(res))); });
  app.delete('/api/runtime/push/subscriptions', (req, res) => { res.json(service.unsubscribe(req.body?.endpoint, sessionId(res))); });
}
