import test from 'node:test';
import assert from 'node:assert/strict';
import { leadingJsonObject } from '../src/runner/harnesses/types.js';

test('leadingJsonObject parses a plain JSON object', () => {
  assert.deepEqual(leadingJsonObject('{"homeagentMemory":"# Notes"}'), { homeagentMemory: '# Notes' });
});

test('leadingJsonObject ignores appended Pi tool excerpts', () => {
  assert.deepEqual(leadingJsonObject('{"homeagentMemory":"# Notes"}\n\n[tool read] {"preview":"other text"}'), { homeagentMemory: '# Notes' });
});

test('leadingJsonObject handles nested objects and braces, escaped quotes and backslashes in strings', () => {
  const proposal = { homeagentMemory: 'A } appears before "{quoted}" and a trailing \\', metadata: { source: 'Pi' } };
  assert.deepEqual(leadingJsonObject(`${JSON.stringify(proposal)}\n\n[tool read] preview`), proposal);
});

test('leadingJsonObject allows leading whitespace', () => {
  assert.deepEqual(leadingJsonObject(' \r\n\t{"homeagentMemory":"# Notes"}'), { homeagentMemory: '# Notes' });
});

test('leadingJsonObject rejects text without a leading JSON object', () => {
  assert.equal(leadingJsonObject('No maintenance proposal.'), undefined);
  assert.equal(leadingJsonObject('[tool read] {"homeagentMemory":"# Tool output"}'), undefined);
});

test('leadingJsonObject rejects JSON arrays', () => {
  assert.equal(leadingJsonObject('[]'), undefined);
  assert.equal(leadingJsonObject('[{"homeagentMemory":"# Notes"}]'), undefined);
});

test('leadingJsonObject rejects malformed or incomplete objects', () => {
  assert.equal(leadingJsonObject('{"homeagentMemory":}'), undefined);
  assert.equal(leadingJsonObject('{"homeagentMemory":"# Notes"'), undefined);
});
