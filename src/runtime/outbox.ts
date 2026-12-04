import { OUTBOX_MAX_ATTEMPTS, type RuntimeStore } from './store.js';
import type { OutboxItem } from './types.js';

interface DispatcherOptions {
  deliver?: (item: OutboxItem) => Promise<void>;
  wecomWebhook?: string;
  telegramToken?: string;
  telegramChatId?: string;
  webpushDeliver?: (item: OutboxItem) => Promise<void>;
  /** Synchronous local fanout committed with the source delivery acknowledgement. */
  onAcknowledged?: (item: OutboxItem) => void;
  onSent?: (item: OutboxItem) => Promise<void> | void;
  now?: () => number;
}
const FETCH_TIMEOUT_MS = 10000;
const MAX_ACK_BYTES = 64 * 1024;
function notificationText(item: OutboxItem): string {
  const text = item.payload.text ?? item.payload.content ?? item.payload.message;
  return (typeof text === 'string' ? text : JSON.stringify(item.payload)).slice(0, 4000);
}
async function acknowledgement(response: Response, channel: string): Promise<Record<string, unknown>> {
  if (!response.ok) { await response.body?.cancel(); throw new Error(`${channel} returned HTTP ${response.status}`); }
  const reader = response.body?.getReader();
  if (!reader) throw new Error(`${channel} returned an empty acknowledgement`);
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > MAX_ACK_BYTES) { await reader.cancel(); throw new Error(`${channel} acknowledgement is too large`); }
      chunks.push(chunk.value);
    }
    let value: unknown;
    try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new Error(`${channel} returned an invalid acknowledgement`); }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${channel} returned an invalid acknowledgement`);
    return value as Record<string, unknown>;
  } finally { reader.releaseLock(); }
}

/** A successful deliver adapter must mean a positive downstream ACK; dashboard storage itself is its ACK. */
export class OutboxDispatcher {
  private interval?: ReturnType<typeof setInterval>;
  private active?: Promise<void>;
  private closed = false;
  constructor(private readonly store: RuntimeStore, private readonly options: DispatcherOptions = {}) {}
  start(): void {
    if (this.interval || this.closed) return;
    this.interval = setInterval(() => { void this.tick().catch(() => {}); }, 1000);
    this.interval.unref();
    void this.tick().catch(() => {});
  }
  tick(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (!this.active) this.active = this.process().finally(() => { this.active = undefined; });
    return this.active;
  }
  async close(): Promise<void> {
    this.closed = true;
    if (this.interval) clearInterval(this.interval);
    this.interval = undefined;
    await this.active;
  }
  private async process(): Promise<void> {
    const clock = () => this.options.now?.() ?? Date.now();
    for (const due of this.store.dueOutbox(clock())) {
      if (this.closed) break;
      const item = this.store.transaction(() => {
        const current = this.store.getOutbox(due.id);
        if (!current || current.status !== 'queued' || current.nextAttemptAt > clock()) return;
        if (current.retryCount >= OUTBOX_MAX_ATTEMPTS) { this.store.updateOutbox({ ...current, status: 'dead' }); return; }
        const claimed: OutboxItem = { ...current, status: 'sending' };
        this.store.updateOutbox(claimed);
        return claimed;
      });
      if (!item) continue;
      try {
        if (this.options.deliver) await this.options.deliver(item);
        else await this.deliver(item);
      } catch (error) {
        this.retry(item, error, clock());
        continue;
      }
      const sent: OutboxItem = { ...item, status: 'sent', sentAt: clock(), error: null };
      try {
        const committed = this.store.transaction(() => {
          if (!this.ownsAttempt(item)) return false;
          this.store.updateOutbox(sent);
          this.options.onAcknowledged?.(sent);
          return true;
        });
        if (!committed) continue;
      } catch (error) {
        this.retry(item, error, clock());
        continue;
      }
      // A failed observer cannot undo the remote ACK and trigger duplicate delivery.
      try { await this.options.onSent?.(sent); } catch { /* Delivery has already committed. */ }
    }
  }
  private ownsAttempt(item: OutboxItem): boolean {
    const current = this.store.getOutbox(item.id);
    return current?.status === 'sending' && current.retryCount === item.retryCount;
  }
  private retry(item: OutboxItem, error: unknown, now: number): void {
    this.store.transaction(() => {
      // Recovery increments the retry count. An older asynchronous callback no longer owns that attempt.
      if (!this.ownsAttempt(item)) return;
      const retryCount = item.retryCount + 1;
      let reason = error instanceof Error ? error.message : 'Notification delivery or acknowledgement commit failed';
      for (const value of [this.options.wecomWebhook, this.options.telegramToken]) if (value) reason = reason.replaceAll(value, '[redacted]');
      this.store.updateOutbox({ ...item, status: retryCount >= OUTBOX_MAX_ATTEMPTS ? 'dead' : 'queued', retryCount,
        nextAttemptAt: now + Math.min(300000, 1000 * 2 ** (retryCount - 1)), error: reason.slice(0, 1024) });
    });
  }
  private async deliver(item: OutboxItem): Promise<void> {
    if (item.channel === 'dashboard') return;
    if (item.channel === 'webpush') {
      if (!this.options.webpushDeliver) throw new Error('WebPush delivery is not configured');
      await this.options.webpushDeliver(item);
      return;
    }
    let address: string, body: Record<string, unknown>;
    if (item.channel === 'wecom') {
      if (!this.options.wecomWebhook) throw new Error('WeCom webhook is not configured');
      let target: URL;
      try { target = new URL(this.options.wecomWebhook); } catch { throw new Error('WeCom webhook URL is invalid'); }
      if (target.username || target.password || target.hash || (target.protocol !== 'https:' && !(target.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(target.hostname)))) throw new Error('WeCom webhook requires HTTPS except on loopback');
      address = target.href;
      body = { msgtype: 'text', text: { content: notificationText(item) } };
    } else {
      if (!this.options.telegramToken || !/^\d+:[A-Za-z0-9_-]+$/.test(this.options.telegramToken) || !this.options.telegramChatId) throw new Error('Telegram credentials are not configured');
      address = `https://api.telegram.org/bot${this.options.telegramToken}/sendMessage`;
      body = { chat_id: this.options.telegramChatId, text: notificationText(item) };
    }
    let response: Response;
    try {
      response = await fetch(address, { method: 'POST', redirect: 'error', credentials: 'omit',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    } catch { throw new Error(`${item.channel} request failed or timed out`); }
    const data = await acknowledgement(response, item.channel);
    if (item.channel === 'telegram' ? data.ok !== true : data.errcode !== 0) throw new Error(`${item.channel} did not acknowledge delivery`);
  }
}
