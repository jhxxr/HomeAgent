import { spawn } from 'node:child_process';
import { mkdirSync, openSync, closeSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const directory = path.join(root, 'tmp/context-audit');
mkdirSync(directory, { recursive: true });
const label = process.argv[2] ?? 'verify';
if (!/^[a-z0-9-]+$/.test(label)) throw new Error('Invalid run label');
const npmEntry = path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
const log = openSync(path.join(directory, `${label}.log`), 'w');
const startedAt = new Date().toISOString();
const child = spawn(process.execPath, [npmEntry, 'run', 'verify'], { cwd: root, stdio: ['ignore', log, log], windowsHide: true });
closeSync(log);
child.on('error', error => writeFileSync(path.join(directory, `${label}.json`), JSON.stringify({ startedAt, completedAt: new Date().toISOString(), error: error.message, exitCode: -1 })));
child.on('exit', (exitCode, signal) => writeFileSync(path.join(directory, `${label}.json`), JSON.stringify({ startedAt, completedAt: new Date().toISOString(), exitCode, signal })));
