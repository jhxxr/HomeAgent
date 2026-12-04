import test from 'node:test';
import assert from 'node:assert/strict';
import { createLlmDriver, formatCliRequest, parseCliResponse, CLI_RESPONSE_SCHEMA } from '../src/runtime/llm-driver.js';
import type { DriverRequest, DriverResponse, RuntimeConfig } from '../src/runtime/types.js';

const config = (overrides: Partial<RuntimeConfig> = {}): RuntimeConfig => ({
  enabled: true, provider: 'anthropic', model: 'claude-sonnet-4-6', apiKey: 'private-api-key',
  memoryDir: 'unused', dreamingHour: 3,
  limits: {
    maxTurnsPerRun: 16, maxFollowupsChain: 5, hourlyScopeTokenCap: 250000,
    deferredApprovalTtlMs: 14400000, memoryIndexLines: 200, memoryIndexBytes: 25600,
    compactAtTokens: 68000, runTimeoutMs: 5000,
  }, ...overrides,
});
const request = (): DriverRequest => ({
  system: 'Fixed system and MEMORY.md', scopeKey: 'scope:test', sessionId: 'session',
  tools: [{ name: 'read_file', description: 'Read a file', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } }],
  messages: [
    { role: 'user', content: 'Inspect both files' },
    { role: 'assistant', content: 'Inspecting.', toolCalls: [
      { id: 'call_a', name: 'read_file', args: { path: 'a.ts' } },
      { id: 'call_b', name: 'read_file', args: { path: 'b.ts' } },
    ] },
    { role: 'tool', toolCallId: 'call_a', content: 'contents a' },
    { role: 'tool', toolCallId: 'call_b', content: 'contents b' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'call_c', name: 'read_file', args: { path: 'c.ts' } }] },
    { role: 'tool', toolCallId: 'call_c', content: 'contents c' },
    { role: 'user', content: 'Explain the result' },
  ],
});
const neutral = (): DriverResponse => ({ content: 'Done', toolCalls: [], usage: { inputTokens: 17, outputTokens: 4 } });
const anthropic = () => ({
  type: 'message', role: 'assistant', content: [{ type: 'text', text: 'Done' }], stop_reason: 'end_turn',
  usage: { input_tokens: 17, output_tokens: 4, cache_creation_input_tokens: 100, cache_read_input_tokens: 200 },
});
const openai = () => ({
  choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'Done' } }],
  usage: { prompt_tokens: 317, completion_tokens: 4 },
});
function mockFetch(response: unknown, status = 200) {
  const sent: Array<{ url: string; init: RequestInit; body: any }> = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    sent.push({ url: String(url), init: init!, body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify(response), { status, headers: { 'content-type': 'application/json' } });
  };
  return { fetch, sent };
}

test('loopback OpenAI configuration may omit a key without sending an undefined bearer credential', async () => {
  const transport = mockFetch(openai());
  await createLlmDriver(config({ provider: 'openai', baseUrl: 'http://127.0.0.1:11434/v1', apiKey: undefined }), transport).generate(request());
  assert.equal((transport.sent[0]!.init.headers as Record<string, string>).authorization, undefined);
  const remote = mockFetch(openai());
  await assert.rejects(createLlmDriver(config({ provider: 'openai', baseUrl: 'https://remote.example/v1', apiKey: undefined }), remote).generate(request()));
  assert.equal(remote.sent.length, 0);
});

test('Anthropic serializes parallel tool batches, subsequent user text, fixed caches, and cache token usage', async () => {
  const transport = mockFetch(anthropic());
  const input = request();
  const original = structuredClone(input);
  const result = await createLlmDriver(config(), transport).generate(input);
  assert.deepEqual(result, { ...neutral(), usage: { inputTokens: 317, outputTokens: 4 } });
  assert.deepEqual(input, original);
  assert.equal(transport.sent.length, 1);
  const { url, body, init } = transport.sent[0]!;
  assert.equal(url, 'https://api.anthropic.com/v1/messages');
  assert.equal(init.redirect, 'error');
  assert.equal((init.headers as Record<string, string>)['anthropic-version'], '2023-06-01');
  assert.equal((init.headers as Record<string, string>)['x-api-key'], 'private-api-key');
  assert.deepEqual(body.system, [{ type: 'text', text: input.system, cache_control: { type: 'ephemeral' } }]);
  assert.deepEqual(body.tools[0].cache_control, { type: 'ephemeral' });
  assert.deepEqual(body.tools[0].input_schema, input.tools[0]!.inputSchema);
  assert.deepEqual(body.messages[1].content, [
    { type: 'text', text: 'Inspecting.' },
    { type: 'tool_use', id: 'call_a', name: 'read_file', input: { path: 'a.ts' } },
    { type: 'tool_use', id: 'call_b', name: 'read_file', input: { path: 'b.ts' } },
  ]);
  assert.deepEqual(body.messages[2], { role: 'user', content: [
    { type: 'tool_result', tool_use_id: 'call_a', content: 'contents a' },
    { type: 'tool_result', tool_use_id: 'call_b', content: 'contents b' },
  ] });
  assert.deepEqual(body.messages[4], { role: 'user', content: [
    { type: 'tool_result', tool_use_id: 'call_c', content: 'contents c' },
    { type: 'text', text: 'Explain the result' },
  ] });
  assert.equal('scopeKey' in body, false);
  assert.equal('sessionId' in body, false);
  assert.ok(!JSON.stringify(body).includes('private-api-key'));
});

test('Anthropic marks only the final tool and stable system as cache boundaries', async () => {
  const transport = mockFetch(anthropic());
  const input = request();
  input.tools.push({ name: 'memory_read', description: 'Read memory', inputSchema: { type: 'object' } });
  await createLlmDriver(config(), transport).generate(input);
  const body = transport.sent[0]!.body;
  assert.equal(body.tools[0].cache_control, undefined);
  assert.deepEqual(body.tools[1].cache_control, { type: 'ephemeral' });
  assert.ok(!JSON.stringify(body.messages).includes('cache_control'));
});

test('OpenAI serializes tool_calls and exact tool_call_id results across batches', async () => {
  const transport = mockFetch(openai());
  const result = await createLlmDriver(config({ provider: 'openai', model: 'gpt-5' }), transport).generate(request());
  assert.deepEqual(result, { ...neutral(), usage: { inputTokens: 317, outputTokens: 4 } });
  const { body, init, url } = transport.sent[0]!;
  assert.equal(url, 'https://api.openai.com/v1/chat/completions');
  assert.equal((init.headers as Record<string, string>).authorization, 'Bearer private-api-key');
  assert.equal(body.max_completion_tokens, 4096);
  assert.equal(body.max_tokens, undefined);
  assert.deepEqual(body.messages[2].tool_calls, [
    { id: 'call_a', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } },
    { id: 'call_b', type: 'function', function: { name: 'read_file', arguments: '{"path":"b.ts"}' } },
  ]);
  assert.deepEqual(body.messages[3], { role: 'tool', tool_call_id: 'call_a', content: 'contents a' });
  assert.deepEqual(body.messages[4], { role: 'tool', tool_call_id: 'call_b', content: 'contents b' });
  assert.equal(body.messages[5].content, null);
  assert.deepEqual(body.messages[6], { role: 'tool', tool_call_id: 'call_c', content: 'contents c' });
  assert.equal(body.tools[0].type, 'function');
  assert.equal(body.tools[0].function.name, 'read_file');
});

test('API roots, version roots, and complete endpoints have a consistent single version path', async () => {
  for (const [baseUrl, expected] of [
    ['https://models.test', 'https://models.test/v1/chat/completions'],
    ['https://models.test/v1/', 'https://models.test/v1/chat/completions'],
    ['https://models.test/proxy', 'https://models.test/proxy/v1/chat/completions'],
    ['https://models.test/proxy/v2', 'https://models.test/proxy/v2/chat/completions'],
    ['http://localhost:1234/v1/chat/completions/', 'http://localhost:1234/v1/chat/completions'],
  ]) {
    const transport = mockFetch(openai());
    await createLlmDriver(config({ provider: 'openai', model: 'compatible', baseUrl }), transport).generate(request());
    assert.equal(transport.sent[0]!.url, expected);
    assert.equal(transport.sent[0]!.body.max_tokens, 4096);
  }
});

test('disabled drivers never call HTTP or CLI, even with missing configuration', async () => {
  let calls = 0;
  const options = { fetch: (async () => { calls++; throw new Error('unexpected'); }) as typeof fetch,
    cli: async () => { calls++; return neutral(); } };
  for (const override of [{ enabled: false }, { provider: 'disabled' as const }, { enabled: false, provider: 'cli' as const }]) {
    await assert.rejects(createLlmDriver(config({ ...override, apiKey: undefined }), options).generate(request()), /disabled/);
  }
  assert.equal(calls, 0);
});

test('invalid configuration cannot send credentials to an unsupported or redirected URL', async () => {
  for (const override of [
    { apiKey: undefined }, { model: '' }, { baseUrl: 'file:///private' }, { baseUrl: 'https://user:password@host.test' },
    { baseUrl: 'https://host.test?secret=private-api-key' }, { baseUrl: 'not-a-url' },
  ]) {
    const transport = mockFetch(anthropic());
    await assert.rejects(createLlmDriver(config(override), transport).generate(request()), /configuration/);
    assert.equal(transport.sent.length, 0);
  }
});

test('both providers parse executable calls as bounded neutral objects', async () => {
  const a = anthropic();
  const anthropicResponse = { ...a, stop_reason: 'tool_use', content: [
    { type: 'text', text: 'Reading' }, { type: 'tool_use', id: 'next_a', name: 'read_file', input: { path: 'next.ts' } },
  ] };
  const openaiResponse = { ...openai(), choices: [{ finish_reason: 'tool_calls', message: {
    role: 'assistant', content: 'Reading', tool_calls: [
      { id: 'next_a', type: 'function', function: { name: 'read_file', arguments: '{"path":"next.ts"}' } },
    ],
  } }] };
  for (const [provider, raw] of [['anthropic', anthropicResponse], ['openai', openaiResponse]] as const) {
    const result = await createLlmDriver(config({ provider }), mockFetch(raw)).generate(request());
    assert.deepEqual(result.toolCalls, [{ id: 'next_a', name: 'read_file', args: { path: 'next.ts' } }]);
    assert.equal(result.content, 'Reading');
  }
});

test('malformed responses never return executable actions or expose response text', async () => {
  const secret = 'secret-body-private-api-key';
  const a = anthropic();
  const oa = openai();
  const toolResponse = (args: unknown, id = 'new_id', name = 'read_file') => ({
    ...oa, choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null,
      tool_calls: [{ id, type: 'function', function: { name, arguments: args } }] } }],
  });
  const bad: Array<['anthropic' | 'openai', unknown]> = [
    ['anthropic', { error: { message: secret } }],
    ['anthropic', { ...a, content: [{ type: 'text', text: 4 }] }],
    ['anthropic', { ...a, content: [{ type: 'thinking', thinking: secret }] }],
    ['anthropic', { ...a, stop_reason: 'max_tokens' }],
    ['anthropic', { ...a, usage: { input_tokens: -1, output_tokens: 1 } }],
    ['anthropic', { ...a, stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'new_id', name: 'read_file', input: [] }] }],
    ['openai', { ...oa, choices: [] }],
    ['openai', { ...oa, choices: [{ finish_reason: 'length', message: { role: 'assistant', content: secret } }] }],
    ['openai', { ...oa, usage: { prompt_tokens: 2.3, completion_tokens: 1 } }],
    ['openai', toolResponse('{private-invalid-json')],
    ['openai', toolResponse('[]')],
    ['openai', toolResponse('{}', 'call_a')],
    ['openai', toolResponse('{}', 'new_id', 'execute_unadvertised_tool')],
    ['openai', toolResponse(JSON.stringify({ content: 'x'.repeat(65536) }))],
    ['openai', { ...oa, choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'x'.repeat(256 * 1024 + 1) } }] }],
  ];
  for (const [provider, raw] of bad) {
    const transport = mockFetch(raw);
    await assert.rejects(createLlmDriver(config({ provider }), transport).generate(request()), error => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /model response/);
      assert.ok(!error.message.includes(secret));
      assert.ok(!error.message.includes('private-api-key'));
      return true;
    });
    assert.equal(transport.sent.length, 1);
  }
});

test('orphaned, unresolved, duplicate, and interrupted tool batches fail before HTTP', async () => {
  const base = request();
  const variations: DriverRequest['messages'][] = [
    [{ role: 'user', content: 'hi' }, { role: 'tool', content: 'orphan', toolCallId: 'missing' }],
    base.messages.slice(0, 3),
    [...base.messages.slice(0, 3), { role: 'user', content: 'interrupted' }],
    [...base.messages.slice(0, 4), { role: 'tool', content: 'duplicate', toolCallId: 'call_a' }],
    [{ role: 'user', content: 'hi', toolCalls: [] }],
    [{ role: 'user', content: 'hi' }, { role: 'assistant', content: '', toolCalls: [
      { id: 'same', name: 'read_file', args: {} }, { id: 'same', name: 'read_file', args: {} },
    ] }],
  ];
  for (const messages of variations) {
    const transport = mockFetch(anthropic());
    await assert.rejects(createLlmDriver(config(), transport).generate({ ...request(), messages }), /model request/);
    assert.equal(transport.sent.length, 0);
  }
});

test('large multibyte tool results are bounded without corrupting UTF-8 or mutating persisted history', async () => {
  const input = request();
  const content = '中😀'.repeat(40000);
  input.messages[2]!.content = content;
  const transport = mockFetch(anthropic());
  await createLlmDriver(config(), transport).generate(input);
  const output = transport.sent[0]!.body.messages[2].content[0].content as string;
  assert.ok(Buffer.byteLength(output) <= 64 * 1024);
  assert.ok(!output.includes('\ufffd'));
  assert.match(output, /Tool result truncated/);
  assert.equal(input.messages[2]!.content, content);
});

test('oversized request arguments, schemas, and deeply nested JSON are rejected before network', async () => {
  const large = request();
  large.messages[1]!.toolCalls![0]!.args = { value: 'x'.repeat(65536) };
  const deep = request();
  let nested: Record<string, unknown> = {};
  for (let i = 0; i < 40; i++) nested = { child: nested };
  deep.tools[0]!.inputSchema = nested;
  const hugeSchema = request(); hugeSchema.tools[0]!.inputSchema = { description: 'x'.repeat(65536) };
  for (const input of [large, deep, hugeSchema]) {
    const transport = mockFetch(anthropic());
    await assert.rejects(createLlmDriver(config(), transport).generate(input), /model request/);
    assert.equal(transport.sent.length, 0);
  }
});

test('HTTP, malformed JSON, oversized bodies, and transport failures expose no secrets and do not retry', async () => {
  const secret = 'private-api-key super-secret response body';
  for (const response of [
    () => new Response(secret, { status: 429 }),
    () => new Response(secret, { status: 200 }),
    () => new Response('{}', { headers: { 'content-length': String(8 * 1024 * 1024 + 1) } }),
    () => new Response(' '.repeat(8 * 1024 * 1024 + 1)),
    () => { throw new Error(`Network failed at https://user:${secret}@host`); },
  ]) {
    let attempts = 0;
    const fetch = (async () => { attempts++; return response(); }) as typeof globalThis.fetch;
    await assert.rejects(createLlmDriver(config(), { fetch }).generate(request()), error => {
      assert.ok(error instanceof Error);
      assert.ok(!error.message.includes('private-api-key'));
      assert.ok(!error.stack?.includes(secret));
      return true;
    });
    assert.equal(attempts, 1);
  }
});

test('pre-abort, in-flight abort, and timeout propagate through HTTP without leaking abort reasons', async () => {
  const pre = new AbortController(); pre.abort('secret reason');
  const transport = mockFetch(anthropic());
  await assert.rejects(createLlmDriver(config(), transport).generate({ ...request(), signal: pre.signal }), { name: 'AbortError' });
  assert.equal(transport.sent.length, 0);

  let captured: AbortSignal | undefined;
  let start!: () => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  const hanging = (async (_url: unknown, init?: RequestInit) => {
    captured = init?.signal ?? undefined; start();
    return new Promise<Response>(() => {}); // Also bounds a transport that ignores cancellation.
  }) as typeof fetch;
  const controller = new AbortController();
  const run = createLlmDriver(config(), { fetch: hanging }).generate({ ...request(), signal: controller.signal });
  await started; controller.abort(new Error('secret reason'));
  await assert.rejects(run, { name: 'AbortError', message: 'Model request aborted' });
  assert.equal(captured?.aborted, true);
  const timeoutConfig = config(); timeoutConfig.limits.runTimeoutMs = 15;
  await assert.rejects(createLlmDriver(timeoutConfig, { fetch: hanging }).generate(request()), { name: 'TimeoutError' });
  assert.equal(captured?.aborted, true);
});

test('CLI prompt uses only neutral descriptions and parser accepts JSON and authoritative CLI usage envelopes', async () => {
  const prompt = formatCliRequest(request());
  assert.match(prompt, /Do not execute commands/);
  assert.match(prompt, /human approvals/);
  assert.ok(prompt.includes('read_file'));
  assert.ok(!prompt.includes('private-api-key'));
  assert.equal(CLI_RESPONSE_SCHEMA.additionalProperties, false);
  assert.deepEqual(parseCliResponse(JSON.stringify(neutral())), neutral());
  assert.deepEqual(parseCliResponse({ subtype: 'success', structured_output: neutral(), usage: {
    input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 4,
  } }), { ...neutral(), usage: { inputTokens: 8, outputTokens: 2 } });
  assert.deepEqual(parseCliResponse(JSON.stringify({ result: JSON.stringify(neutral()), is_error: false })), neutral());
  for (const raw of ['```json\n{}\n```', { content: '', toolCalls: [], usage: {} },
    { result: JSON.stringify(neutral()), is_error: true },
    { ...neutral(), toolCalls: [{ id: 'id', name: 'read_file', args: 'bad' }] }]) {
    assert.throws(() => parseCliResponse(raw), /model response/);
  }
});

test('CLI callback preserves routing and cancellation while rejecting invented tools', async () => {
  let received: DriverRequest | undefined;
  const driver = createLlmDriver(config({ provider: 'cli', apiKey: undefined }), {
    cli: async input => { received = input; return neutral(); },
  });
  assert.deepEqual(await driver.generate(request()), neutral());
  assert.equal(received?.scopeKey, 'scope:test');
  assert.equal(received?.sessionId, 'session');
  assert.ok(received?.signal instanceof AbortSignal);
  const invalidDriver = createLlmDriver(config({ provider: 'cli' }), { cli: async () => ({ ...neutral(), toolCalls: [
    { id: 'new', name: 'native_shell', args: { command: 'dangerous' } },
  ] }) });
  await assert.rejects(invalidDriver.generate(request()), /model response/);
  const timeoutConfig = config({ provider: 'cli' }); timeoutConfig.limits.runTimeoutMs = 15;
  let signal: AbortSignal | undefined;
  await assert.rejects(createLlmDriver(timeoutConfig, { cli: async input => {
    signal = input.signal; return new Promise<DriverResponse>(() => {});
  } }).generate(request()), { name: 'TimeoutError' });
  assert.equal(signal?.aborted, true);
});

test('cancelling during a response body read releases the underlying stream', async () => {
  let ready!: () => void;
  const reading = new Promise<void>(resolve => { ready = resolve; });
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull() { ready(); },
    cancel() { cancelled = true; },
  });
  const controller = new AbortController();
  const fetch = (async () => new Response(stream)) as typeof globalThis.fetch;
  const run = createLlmDriver(config(), { fetch }).generate({ ...request(), signal: controller.signal });
  await reading;
  // Wait for fetch's response handler to attach the body's cancellation listener.
  await new Promise<void>(resolve => setImmediate(resolve));
  controller.abort();
  await assert.rejects(run, { name: 'AbortError' });
  assert.equal(cancelled, true);
});

test('CLI parser refuses cyclic or excessively nested transport envelopes', () => {
  const cyclic: Record<string, unknown> = {}; cyclic.structured_output = cyclic;
  assert.throws(() => parseCliResponse(cyclic), /model response/);
  let nested: unknown = neutral();
  for (let index = 0; index < 10; index++) nested = { structured_output: nested };
  assert.throws(() => parseCliResponse(nested), /model response/);
});
