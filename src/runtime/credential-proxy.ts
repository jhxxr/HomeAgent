import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';

export interface CredentialRoute {
  /** Exact administrator-controlled HTTPS hostname, with no wildcard, port or URL. */
  host: string;
  /** Fixed injected credentials; these are never returned to the caller. */
  headers: Record<string, string>;
  allowedMethods?: string[];
  pathPrefixes?: string[];
  allowedRequestHeaders?: string[];
}
export interface CredentialRequest {
  url: string; method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal;
}
export interface CredentialResponse { status: number; headers: Record<string, string>; body: string }
export interface PinnedCredentialRequest {
  url: URL; method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal;
  address: string; family: number; maxResponseBytes: number; timeoutMs: number;
}
export interface CredentialProxyOptions {
  routes: CredentialRoute[];
  lookup?: (hostname: string) => Promise<{ address: string; family: number }[]>;
  /** Trusted server integration/testing seam. Must honor the supplied pinned address, TLS name, no redirects and byte/timeout limits. */
  transport?: (request: PinnedCredentialRequest) => Promise<CredentialResponse>;
  maxResponseBytes?: number;
  timeoutMs?: number;
}

/** Reject special-use ranges as well as private addresses, including IPv4 embedded in IPv6. */
export function isPublicAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [a = 0, b = 0, c = 0] = address.split('.').map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || b === 0 || (b === 88 && c === 99))) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) || (a === 203 && b === 0 && c === 113));
  }
  if (isIP(address) === 6) {
    // Restrict to global unicast 2000::/3, excluding transition, benchmark, documentation and protocol ranges.
    const parts = address.split(':');
    const first = Number.parseInt(parts[0]!, 16), second = Number.parseInt(parts[1] || '0', 16);
    return first >= 0x2000 && first <= 0x3fff && first !== 0x2002 && first !== 0x3fff &&
      !(first === 0x2001 && (second <= 0x1ff || second === 0xdb8)) && !/[.%]/.test(address);
  }
  return false;
}

async function pinnedTransport(input: PinnedCredentialRequest): Promise<CredentialResponse> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(input.url, {
      method: input.method, headers: input.headers, signal: input.signal,
      servername: input.url.hostname, agent: false,
      lookup: (_hostname, options, callback) => {
        if ((options as { all?: boolean }).all) {
          const all = callback as unknown as (error: NodeJS.ErrnoException | null, addresses: { address: string; family: number }[]) => void;
          all(null, [{ address: input.address, family: input.family }]);
        } else callback(null, input.address, input.family);
      },
    }, response => {
      if ((response.statusCode ?? 0) >= 300 && (response.statusCode ?? 0) < 400) {
        response.destroy(); req.destroy(); reject(new Error('Credential proxy redirects are forbidden')); return;
      }
      const chunks: Buffer[] = []; let bytes = 0;
      response.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > input.maxResponseBytes) { response.destroy(); req.destroy(new Error('Credential proxy response exceeds limit')); }
        else chunks.push(chunk);
      });
      response.on('error', reject);
      response.on('end', () => {
        const headers: Record<string, string> = {};
        for (const name of ['content-type', 'etag', 'last-modified', 'retry-after']) {
          const value = response.headers[name];
          if (typeof value === 'string') headers[name] = value;
        }
        resolve({ status: response.statusCode ?? 502, headers, body: Buffer.concat(chunks).toString('utf8') });
      });
    });
    const timeout = setTimeout(() => req.destroy(new Error('Credential proxy request timed out')), input.timeoutMs);
    timeout.unref();
    req.on('close', () => clearTimeout(timeout));
    req.on('error', reject);
    req.end(input.body);
  });
}

export class CredentialProxy {
  readonly #routes = new Map<string, CredentialRoute>();
  readonly #secrets: string[];
  readonly #lookup: NonNullable<CredentialProxyOptions['lookup']>;
  readonly #transport: NonNullable<CredentialProxyOptions['transport']>;
  readonly #maxResponseBytes: number;
  readonly #timeoutMs: number;

  constructor(options: CredentialProxyOptions) {
    const secrets = new Set<string>();
    for (const configured of options.routes) {
      const host = configured.host.toLowerCase();
      if (!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*$/.test(host) ||
        /(?:^|\.)(?:localhost|local|internal|home|test|invalid)$/.test(host) || this.#routes.has(host)) throw new Error('Credential route needs a unique exact public hostname');
      const route = structuredClone(configured); route.host = host;
      for (const [name, value] of Object.entries(route.headers)) {
        if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || /^(?:host|connection|transfer-encoding|content-length|proxy-)/i.test(name) || /[\r\n\0]/.test(value)) throw new Error('Invalid fixed credential header');
        const basic = /^Basic\s+(.+)$/i.exec(value);
        const decoded = basic ? Buffer.from(basic[1]!, 'base64').toString('utf8') : '';
        for (const secret of [value, value.replace(/^(?:Bearer|Basic|Token)\s+/i, ''), decoded, decoded.includes(':') ? decoded.slice(decoded.indexOf(':') + 1) : '']) {
          if (!secret) continue;
          for (const variant of [secret, encodeURIComponent(secret), encodeURI(secret), Buffer.from(secret).toString('base64'), Buffer.from(secret).toString('hex'), JSON.stringify(secret).slice(1, -1)]) secrets.add(variant);
        }
      }
      if (route.pathPrefixes?.some(prefix => !prefix.startsWith('/') || /[?#\\\0]/.test(prefix) || prefix.split('/').includes('..'))) throw new Error('Invalid credential route path prefix');
      this.#routes.set(host, route);
    }
    this.#secrets = [...secrets].sort((a, b) => b.length - a.length);
    this.#lookup = options.lookup ?? (async hostname => dnsLookup(hostname, { all: true, verbatim: true }));
    this.#transport = options.transport ?? pinnedTransport;
    this.#maxResponseBytes = Math.min(1_048_576, Math.max(1, options.maxResponseBytes ?? 262_144));
    this.#timeoutMs = Math.min(60_000, Math.max(1, options.timeoutMs ?? 15_000));
  }

  private redact(text: string): string {
    let result = text;
    for (const secret of this.#secrets) result = result.split(secret).join('[REDACTED]');
    return result;
  }

  async request(input: CredentialRequest): Promise<CredentialResponse> {
    let url: URL;
    try { url = new URL(input.url); } catch { throw new Error('Credential proxy requires an absolute HTTPS URL'); }
    if (url.protocol !== 'https:' || (url.port && url.port !== '443') || url.username || url.password || url.search || url.hash || /[\\\0]/.test(input.url) || /%(?:2e|2f|5c|00)/i.test(url.pathname)) {
      throw new Error('Credential proxy forbids URL credentials, queries, fragments, redirects and non-HTTPS destinations');
    }
    const route = this.#routes.get(url.hostname);
    if (!route) throw new Error('Credential proxy destination is not allowlisted');
    if (route.pathPrefixes && !route.pathPrefixes.some(prefix => url.pathname === prefix || url.pathname.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`))) throw new Error('Credential proxy path is not allowlisted');
    const method = (input.method ?? 'GET').toUpperCase();
    if (!(route.allowedMethods ?? ['GET', 'HEAD']).includes(method)) throw new Error('Credential proxy method is not allowlisted');
    const headers: Record<string, string> = {};
    const allowedHeaders = new Set((route.allowedRequestHeaders ?? ['accept', 'content-type']).map(name => name.toLowerCase()));
    const fixedHeaders = new Set(Object.keys(route.headers).map(name => name.toLowerCase()));
    for (const [name, value] of Object.entries(input.headers ?? {})) {
      const normalized = name.toLowerCase();
      if (!allowedHeaders.has(normalized) || fixedHeaders.has(normalized) || /(?:auth|cookie|token|secret|key|^host$|^proxy-|^connection$|^content-length$|^transfer-encoding$)/i.test(normalized) || /[\r\n\0]/.test(value)) throw new Error('Caller-controlled credential or routing headers are forbidden');
      headers[normalized] = value;
    }
    if (Buffer.byteLength(input.body ?? '') > this.#maxResponseBytes) throw new Error('Credential proxy request exceeds limit');
    const addresses = await this.#lookup(url.hostname).catch(() => { throw new Error('Credential proxy DNS lookup failed'); });
    if (!addresses.length || addresses.some(item => !isPublicAddress(item.address) || isIP(item.address) !== item.family)) throw new Error('Credential proxy denies private or special-use network targets');
    Object.assign(headers, route.headers);
    let response: CredentialResponse;
    try {
      response = await this.#transport({ url, method, headers, body: input.body, signal: input.signal, address: addresses[0]!.address,
        family: addresses[0]!.family, maxResponseBytes: this.#maxResponseBytes, timeoutMs: this.#timeoutMs });
    } catch { throw new Error('Credential proxy upstream request failed'); }
    if (response.status >= 300 && response.status < 400) throw new Error('Credential proxy redirects are forbidden');
    if (Buffer.byteLength(response.body) > this.#maxResponseBytes) throw new Error('Credential proxy response exceeds limit');
    const safeHeaders: Record<string, string> = {};
    for (const name of ['content-type', 'etag', 'last-modified', 'retry-after']) if (response.headers[name]) safeHeaders[name] = this.redact(response.headers[name]!);
    let body = this.redact(response.body);
    try {
      const parsed: unknown = JSON.parse(body);
      const scrub = (value: unknown): unknown => {
        if (typeof value === 'string') return this.redact(value);
        if (Array.isArray(value)) return value.map(scrub);
        if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [this.redact(key),
          /(?:auth|password|secret|token|api.?key|cookie|private.?key|credential)/i.test(key) ? '[REDACTED]' : scrub(item)]));
        return value;
      };
      body = JSON.stringify(scrub(parsed));
    } catch { /* Non-JSON responses have already had fixed credential values removed. */ }
    return { status: response.status, headers: safeHeaders, body };
  }
}
