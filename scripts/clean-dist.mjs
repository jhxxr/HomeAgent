import { lstat, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = await realpath(fileURLToPath(new URL('../', import.meta.url)));
const output = path.join(root, 'dist');

let info;
try {
  info = await lstat(output);
} catch (error) {
  if (error?.code === 'ENOENT') process.exit(0);
  throw error;
}

if (!info.isDirectory() || info.isSymbolicLink()) {
  throw new Error(`Refusing to clean non-directory build output: ${output}`);
}

const resolvedOutput = await realpath(output);
const relative = path.relative(root, resolvedOutput);
if (relative !== 'dist') {
  throw new Error(`Refusing to clean build output outside the project: ${resolvedOutput}`);
}

await rm(output, { recursive: true });
