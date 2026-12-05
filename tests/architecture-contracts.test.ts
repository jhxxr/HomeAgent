import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { memoryIndexSchema, runExecuteSchema, runInitAckSchema, runFinishedSchema } from '../src/shared/protocol-v2.js';
import { memoryIndexLineCount } from '../src/shared/memory-limits.js';
import { delegationToolDefinitions, delegationToolSchemas } from '../src/shared/delegation.js';

test('all memory wire boundaries enforce UTF-8 bytes and logical lines', () => {
  const eventId = randomUUID(), sessionId = randomUUID();
  const frames = [
    [runInitAckSchema, { type: 'run.init_ack', eventId, sessionId, worktreePath: '/project', branchName: 'main' }],
    [runFinishedSchema, { type: 'run.finished', eventId, sessionId, outcome: 'completed', finalText: '' }],
    [runExecuteSchema, { type: 'run.execute', eventId, sessionId, scopeKey: 'device:project', projectSlug: 'project', harness: 'codex',
      principal: { id: 'test', scopes: ['read'], devices: null, projects: null }, useIsolatedWorktree: true, prompt: 'test', maxTurns: 1 }],
  ] as const;
  for (const [schema, frame] of frames) {
    for (const separator of ['\n', '\r\n', '\r']) {
      assert.equal(schema.safeParse({ ...frame, memoryIndex: Array(200).fill('x').join(separator) + separator }).success, true);
      assert.equal(schema.safeParse({ ...frame, memoryIndex: Array(201).fill('x').join(separator) }).success, false);
    }
    const exact = '中'.repeat(8533) + 'a';
    assert.equal(Buffer.byteLength(exact), 25600);
    assert.equal(schema.safeParse({ ...frame, memoryIndex: exact }).success, true);
    assert.equal(schema.safeParse({ ...frame, memoryIndex: exact + '😀' }).success, false);
  }
  assert.equal(memoryIndexLineCount(''), 0);
  assert.equal(memoryIndexLineCount('\n'), 1);
  assert.equal(memoryIndexSchema.safeParse('').success, true);
});

test('public delegation metadata covers exactly its validated API schemas', () => {
  const names = delegationToolDefinitions.map(tool => tool.name);
  assert.equal(new Set(names).size, names.length);
  assert.deepEqual([...names].sort(), Object.keys(delegationToolSchemas).sort());
  for (const tool of delegationToolDefinitions) {
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.ok(tool.description.length > 0);
  }
});
