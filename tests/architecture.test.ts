import test from 'node:test';
import assert from 'node:assert/strict';
// @ts-expect-error The standalone lint module is JavaScript and is also run directly in CI.
import { architectureProblems } from '../scripts/lib/architecture.mjs';

const inspect = (file: string, text: string): string[] => architectureProblems(new Map([[file, text]]));

test('architecture lint rejects cross-layer access through all supported module forms', () => {
  for (const statement of [
    "import { Tools } from '../runner/tools.js';",
    "export * from '../runner/tools.js';",
    "const tools = await import('../runner/tools.js');",
    "const tools = require('../runner/tools.js');",
    "type Tools = import('../runner/tools.js').Tools;",
    "import tools = require('../runner/tools.js');",
  ]) assert.equal(inspect('src/server/feature.ts', statement).length, 1, statement);
  for (const [file, target] of [
    ['src/shared/feature.ts', '../runtime/store.js'],
    ['src/runtime/feature.ts', '../server/store.js'],
    ['src/runner/feature.ts', '../server/store.js'],
    ['src/server/feature.ts', '../../scripts/init.mjs'],
  ]) assert.equal(inspect(file!, `import '${target}';`).length, 1);
});

test('architecture lint catches direct process imports and computed module loading', () => {
  for (const module of ['node:child_process', 'child_process', 'node-pty']) {
    for (const layer of ['server', 'runtime', 'shared']) assert.equal(inspect(`src/${layer}/feature.ts`, `import '${module}';`).length, 1);
  }
  assert.equal(inspect('src/runner/feature.ts', "import 'node:child_process';").length, 0);
  assert.equal(inspect('src/server/feature.ts', 'await import(userInput);').length, 1);
  for (const module of ['file:///project/src/runner/tools.js', '/project/src/runner/tools.js', 'C:/project/src/runner/tools.js', '#runner/tools', 'src/runner/tools.js']) {
    assert.equal(inspect('src/server/feature.ts', `import '${module}';`).length, 1, module);
  }
});

test('architecture lint accepts allowed dependencies and ignores comments and ordinary strings', () => {
  for (const layer of ['runner', 'runtime', 'server', 'shared']) {
    assert.deepEqual(inspect(`src/${layer}/feature.ts`, "import '../shared/protocol.js';"), []);
  }
  assert.deepEqual(inspect('src/server/feature.ts', "export * from '../runtime/types.js';"), []);
  assert.deepEqual(inspect('src/server/feature.ts', "// import '../runner/tools.js'\nconst example = \"require('child_process')\";"), []);
});
