import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, readdirSync, copyFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const root = fileURLToPath(new URL('../../', import.meta.url));
const [id, checkout] = process.argv.slice(2);
if (!/^sample-[a-f0-9]{10}$/.test(id ?? '') || !checkout) throw new Error('Usage: grade.mjs sample-<id> <checkout>');
const directory = path.join(root, 'tmp/context-audit/blinded', id);
mkdirSync(directory, { recursive: true });
const npmEntry = path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
const sha256 = value => createHash('sha256').update(value).digest('hex');
const sanitize = text => text.replaceAll(checkout, '<checkout>').replaceAll(checkout.replaceAll('\\', '/'), '<checkout>')
  .replaceAll(root, '<parent>').replaceAll(root.replaceAll('\\', '/'), '<parent>')
  .replaceAll(path.dirname(checkout), '<workspace>').replace(/[A-Z]:[\\/]+Users[\\/]+[^\\/\s"']+/gi, '<user-home>').replace(/\b[a-f0-9]{40,64}\b/g, '<hash>')
  .replace(/^diff --git .*\n|^index .*\n/gm, '');
const gates = [];
for (const args of [[npmEntry, 'run', 'lint'], [npmEntry, 'run', 'check'], [npmEntry, 'run', 'build'], ['--import', 'tsx', '--test', '--test-concurrency=1', 'tests/runtime-memory.test.ts']]) {
  const result = spawnSync(process.execPath, args, { cwd: checkout, encoding: 'utf8', windowsHide: true, timeout: 180_000, maxBuffer: 8 * 1024 * 1024 });
  const name = args.includes('lint') ? 'lint' : args.includes('check') ? 'check' : args.includes('build') ? 'build' : 'existing-memory-tests';
  gates.push({ name, passed: result.status === 0, exitCode: result.status, error: result.error?.message });
  writeFileSync(path.join(directory, `${name}.txt`), sanitize((result.stdout ?? '') + (result.stderr ?? '')));
}
const probeResult = spawnSync(process.execPath, ['--test', '--test-reporter=tap', path.join(root, 'scripts/context-eval/probes.mjs')], {
  cwd: checkout, env: { ...process.env, HA_EVAL_BUILD: path.join(checkout, 'dist') }, encoding: 'utf8', windowsHide: true, timeout: 180_000, maxBuffer: 8 * 1024 * 1024,
});
const probeText = (probeResult.stdout ?? '') + (probeResult.stderr ?? '');
const categories = [...probeText.matchAll(/^(ok|not ok) \d+ - ([a-z-]+)\s*$/gm)].map(match => ({ category: match[2], passed: match[1] === 'ok', points: match[1] === 'ok' ? 2 : 0 }));
if (categories.length !== 8) throw new Error(`Expected 8 objective categories for ${id}; got ${categories.length}`);
writeFileSync(path.join(directory, 'probes.txt'), sanitize(probeText));
const diff = execFileSync('git', ['diff', '--no-ext-diff', '--no-color', 'HEAD', '--', 'src/runtime/memory-store.ts'], { cwd: checkout, encoding: 'utf8', windowsHide: true });
let reviewDiff = diff;
for (const filename of readdirSync(path.join(checkout, 'tests')).filter(file => file === 'runtime-memory-remove.test.ts')) {
  reviewDiff += `\n--- /dev/null\n+++ b/tests/${filename}\n` + readFileSync(path.join(checkout, 'tests', filename), 'utf8').split('\n').map(line => `+${line}`).join('\n');
}
writeFileSync(path.join(directory, 'change.diff'), sanitize(reviewDiff));
copyFileSync(path.join(checkout, 'dist/runtime/memory-store.js'), path.join(directory, 'memory-store.js'));
const summary = { id, gates, categories, automaticScore: gates.every(gate => gate.passed) ? categories.reduce((sum, category) => sum + category.points, 0) : 0,
  gatesPassed: gates.every(gate => gate.passed), probeExitCode: probeResult.status };
writeFileSync(path.join(root, 'tmp/context-audit', `${id}-integrity.json`), JSON.stringify({
  diffSha256: sha256(readFileSync(path.join(directory, 'change.diff'))), artifactSha256: sha256(readFileSync(path.join(directory, 'memory-store.js'))),
}, null, 2) + '\n');
writeFileSync(path.join(directory, 'automatic.json'), JSON.stringify(summary, null, 2) + '\n');
console.log(JSON.stringify(summary));
