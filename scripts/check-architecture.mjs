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
if (problems.length) {
  console.error(problems.join('\n'));
  process.exitCode = 1;
} else console.log(`Architecture check passed: ${sources.size} source files; layer and process-execution boundaries enforced.`);
