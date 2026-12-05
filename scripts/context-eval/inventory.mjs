import { execFileSync } from 'node:child_process';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, windowsHide: true });
const filenames = git('ls-files', '-z').split('\0').filter(file => /\.(?:md|mdc|rst|txt)$/i.test(file) || /(?:^|\/)(?:AGENTS|CLAUDE|SKILL)\.md$/i.test(file) || /(?:^|\/)(?:\.cursorrules|\.windsurfrules)$/.test(file));
const sha256 = data => createHash('sha256').update(data).digest('hex');
const files = [];
for (const filename of filenames) {
  const current = await readFile(path.join(root, filename));
  const committed = execFileSync('git', ['show', `HEAD:${filename}`], { cwd: root, maxBuffer: 32 * 1024 * 1024, windowsHide: true });
  files.push({ path: filename, bytes: current.length, sha256: sha256(current), committedBytes: committed.length, committedSha256: sha256(committed),
    userModified: !current.equals(committed),
    role: filename.startsWith('licenses/') || filename === 'THIRD_PARTY_NOTICES.md' ? 'legal-attribution'
      : /(?:^|\/)(?:AGENTS|CLAUDE|SKILL)\.md$/i.test(filename) || /\.mdc$|rules$/.test(filename) ? 'agent-instructions'
        : /(?:ARCHITECTURE|IMPLEMENTATION|ALWAYS_ON_V2_(?:PLAN|EXECUTION)|DEVELOPMENT_WORKFLOW)/.test(filename) ? 'engineering-guidance'
          : /CHANGELOG|VALIDATION|ACCEPTANCE/.test(filename) ? 'historical-or-acceptance' : 'operator-reference' });
}
const result = { sourceCommit: git('rev-parse', 'HEAD').trim(), generatedAt: new Date().toISOString(),
  instructionDiscovery: { rootInstructions: [], repositorySkills: [], cursorRules: [], ignoredLocalDirectory: '.claude/worktrees (contains only an unrelated .git pointer)',
    externalHarnessSkills: ['graphify metadata is supplied by the user environment; outside repository scope; not opened or used by the parent'] },
  files, totalBytes: files.reduce((sum, file) => sum + file.bytes, 0) };
await mkdir(path.join(root, 'docs/context-audit'), { recursive: true });
await writeFile(path.join(root, 'docs/context-audit/inventory.json'), JSON.stringify(result, null, 2) + '\n');
console.log(`${files.length} files, ${result.totalBytes} bytes; inventory records committed and working copies separately.`);
