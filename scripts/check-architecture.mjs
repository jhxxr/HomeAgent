import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { architectureProblems } from './lib/architecture.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const sources = new Map();
async function walk(directory) {
  for (const entry of await readdir(path.join(root, directory), { withFileTypes: true })) {
    const filename = `${directory}/${entry.name}`;
    if (entry.isDirectory()) await walk(filename);
    else if (/\.[cm]?tsx?$/.test(entry.name)) sources.set(filename, await readFile(path.join(root, filename), 'utf8'));
  }
}
await walk('src');
const problems = architectureProblems(sources);
const manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
if (Object.keys({ ...manifest.dependencies, ...manifest.devDependencies, ...manifest.optionalDependencies }).includes('node-pty')) {
  problems.push('package.json: PTY dependencies are forbidden; use supervised child processes in the Runner');
}
if (Object.keys(manifest.imports ?? {}).length) problems.push('package.json: import aliases require explicit layer resolution before use');
const config = JSON.parse(await readFile(path.join(root, 'tsconfig.json'), 'utf8'));
if (config.compilerOptions?.paths || config.compilerOptions?.baseUrl) problems.push('tsconfig.json: module aliases require explicit layer resolution before use');
if (problems.length) {
  console.error(problems.join('\n'));
  process.exitCode = 1;
} else console.log(`Architecture check passed: ${sources.size} source files; layer and process-execution boundaries enforced.`);
