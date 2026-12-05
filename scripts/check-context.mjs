import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';

const budget = JSON.parse(readFileSync('docs/context-audit/text-budget.json', 'utf8'));
const files = [...new Set(execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8', windowsHide: true }).split('\0').filter(filename => filename && existsSync(filename)))];
const byPath = new Map(budget.files.map(file => [file.path, file]));
const problems = [];
const instructions = files.filter(filename => /(?:^|\/)(?:AGENTS|CLAUDE|GEMINI|SKILL)\.md$|(?:^|\/)copilot-instructions\.md$|^\.cursor\/rules\/|\.mdc$/i.test(filename));
for (const filename of instructions) if (!budget.automaticInstructionFiles.includes(filename)) problems.push(`${filename}: extra instructions need a measured justification and reviewed text budget`);
for (const filename of files.filter(filename => /\.md$/i.test(filename))) {
  const limit = byPath.get(filename)?.maxBytes;
  if (limit !== null && limit !== undefined && readFileSync(filename).length > limit) problems.push(`${filename}: exceeds ${limit}-byte active-guidance budget`);
  if (!byPath.has(filename) && !filename.startsWith('docs/context-audit/')) problems.push(`${filename}: unbudgeted prose; use a checked contract or register concise human judgment`);
}
if (readFileSync('AGENTS.md').length > 128) problems.push('AGENTS.md: common irreducible root must fit 128 bytes');
if (problems.length) { console.error(problems.join('\n')); process.exitCode = 1; }
else console.log(`Context check passed: ${instructions.length} minimal instruction file; active documentation fits its byte budgets.`);
