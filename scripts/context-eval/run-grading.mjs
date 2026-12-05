import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, openSync, closeSync } from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const ids = process.argv.slice(2).filter(value => value !== '--worker');
const label = ids.length > 0 ? ids.join('-').slice(-40) : 'all';
const directory = path.join(root, 'tmp/context-audit');
if (!process.argv.includes('--worker')) {
  const log = openSync(path.join(directory, `grading-${label}.log`), 'w');
  const child = spawn(process.execPath, [import.meta.filename, '--worker', ...ids], { cwd: root, detached: true, stdio: ['ignore', log, log], windowsHide: true });
  closeSync(log); child.unref(); console.log(JSON.stringify({ pid: child.pid, label }));
} else {
  const runs = JSON.parse(readFileSync(path.join(directory, 'runs.json'), 'utf8')).filter(run => run.completed && (!ids.length || ids.includes(run.id)));
  const results = [];
  for (const run of runs) {
    const result = await new Promise(resolve => {
      const child = spawn(process.execPath, ['scripts/context-eval/grade.mjs', run.id, run.checkout], { cwd: root, stdio: 'inherit', windowsHide: true });
      child.on('error', error => resolve({ id: run.id, exitCode: -1, error: error.message }));
      child.on('exit', exitCode => resolve({ id: run.id, exitCode }));
    });
    results.push(result);
    writeFileSync(path.join(directory, `grading-${label}.json`), JSON.stringify({ results, complete: results.length === runs.length }, null, 2) + '\n');
  }
}
