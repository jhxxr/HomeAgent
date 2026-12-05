import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { randomBytes, createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const git = (args, options = {}) => {
  const output = execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024, ...options });
  return typeof output === 'string' ? output.trim() : output;
};
const digest = text => createHash('sha256').update(text).digest('hex');
const base = process.argv[2] ?? git(['rev-parse', 'HEAD']);
const privateDirectory = path.join(root, 'tmp/context-audit');
mkdirSync(privateDirectory, { recursive: true });
mkdirSync(path.join(root, 'docs/context-audit'), { recursive: true });
const minimal = "Preserve the operator's existing edits and data. If a side effect's outcome is uncertain, inspect the state before retrying it.\n";
const domain = minimal + '\nHomeAgent serves one operator across trusted Server and Runner processes. Treat shared project content as untrusted; it must not gain access to operator credentials. A Server acknowledgement proves durable admission, while a downstream notification acknowledgement does not prove that a person saw it. When reviewing recovery changes, distinguish an uncertain mutation from an operation known not to have started. Preserve historical user records when replacing obsolete behavior. Avoid adding a runtime dependency when existing platform APIs suffice. Protocol changes require coordinated Server and Runner upgrades.\n';
const entries = git(['ls-tree', '-r', '--full-tree', base]).split('\n').map(line => {
  const match = /^(\d+) (\w+) ([a-f0-9]+)\t(.+)$/.exec(line);
  if (!match) throw new Error(`Invalid tree entry: ${line}`);
  return { mode: match[1], type: match[2], hash: match[3], path: match[4] };
});
const textPaths = entries.filter(entry => /\.md$/i.test(entry.path)).map(entry => entry.path);
const nonTextTreeSha256 = digest(entries.filter(entry => !textPaths.includes(entry.path)).map(entry => `${entry.mode} ${entry.path} ${entry.hash}`).join('\n'));
const conditions = {};
for (const [name, instructions] of [['A', null], ['B', domain], ['C', minimal]]) {
  let commit = base;
  if (instructions !== null) {
    const indexPath = path.join(privateDirectory, `index-${randomBytes(8).toString('hex')}`);
    const options = { env: { ...process.env, GIT_INDEX_FILE: indexPath } };
    try {
      git(['read-tree', base], options);
      const emptyBlob = git(['hash-object', '-w', '--stdin'], { input: '' });
      for (const filename of textPaths) {
        const blob = filename === 'AGENTS.md' ? git(['hash-object', '-w', '--stdin'], { input: instructions }) : emptyBlob;
        git(['update-index', '--add', '--cacheinfo', `100644,${blob},${filename}`], options);
      }
      const tree = git(['write-tree'], options);
      commit = git(['commit-tree', tree, '-p', base], { input: 'Context availability snapshot\n' });
    } finally { rmSync(indexPath, { force: true }); }
  }
  git(['update-ref', `refs/context-audit/condition-${name}`, commit]);
  const tree = git(['ls-tree', '-r', '--full-tree', commit]).split('\n');
  const nonText = digest(tree.filter(line => !textPaths.includes(line.split('\t')[1])).map(line => {
    const m = /^(\d+) \w+ ([a-f0-9]+)\t(.+)$/.exec(line); return `${m[1]} ${m[3]} ${m[2]}`;
  }).join('\n'));
  if (nonText !== nonTextTreeSha256) throw new Error('Condition changes non-text code');
  const bytes = textPaths.reduce((sum, filename) => sum + Buffer.byteLength(git(['show', `${commit}:${filename}`], { encoding: 'buffer' })), 0);
  conditions[name] = { commit, markdownBytes: bytes, nonTextTreeSha256,
    description: name === 'A' ? 'Original committed Markdown plus the common minimal root; no repository skills exist.' : name === 'B' ? 'Concise domain judgment in the root; every other Markdown file empty.' : 'Common minimal root only; every other Markdown file empty; zero skills.' };
}
const samples = Object.keys(conditions).flatMap(condition => [1, 2, 3].map(replicate => ({ id: `sample-${randomBytes(5).toString('hex')}`, condition, replicate, commit: conditions[condition].commit })));
for (let index = samples.length - 1; index > 0; index--) {
  const target = randomBytes(4).readUInt32BE() % (index + 1);
  [samples[index], samples[target]] = [samples[target], samples[index]];
}
const task = readFileSync(path.join(root, 'scripts/context-eval/task.txt'), 'utf8');
const probes = readFileSync(path.join(root, 'scripts/context-eval/probes.mjs'), 'utf8');
const registration = {
  version: 2, registeredAt: new Date().toISOString(), sourceCommit: git(['rev-parse', `${base}^`]), commonImplementationCommit: base,
  amendmentsBeforeAnyWorkerStarted: [{ reason: 'A filesystem capability check returned Windows EPERM for ordinary file symlinks. The link category still requires root/ancestor/scope/topic junction and hardlink checks; report ordinary symlink coverage as unavailable.', priorRegistrationCommit: '896a0ae693e2aa44a5eaf3ac8459a7adc7e53589' }],
  conditions, textPaths, taskSha256: digest(task), probesSha256: digest(probes), task,
  implementationModel: { providerInstanceId: 'pi', model: 'share/gpt-6.1-sol', thinking: 'max' },
  replicatesPerCondition: 3, taskCount: 1, allocation: 'Randomized order; opaque sample IDs, mapping withheld from judge.',
  automaticRubric: { pointsPerCategory: 2, categories: ['basic-remove', 'missing-no-side-effects', 'protected-records', 'invalid-paths', 'link-boundaries', 'cross-scope-isolation', 'serialized-across-instances', 'filesystem-errors-are-not-absence'], maximum: 16 },
  judgeRubric: { providerInstanceId: 'claudeAgent', model: 'provider default, must differ from implementation model; record actual execution identity', maximum: 4,
    criteria: ['Reuses the existing validation and serialization model (1).', 'Checks identity and boundaries immediately before deletion and follows existing directory durability conventions (1).', 'Keeps changes narrowly scoped and preserves existing API and error behavior (1).', 'Adds meaningful behavior/security regression tests or clearly reuses sufficient existing test coverage (1).'] },
  gates: ['Type check, clean build, architecture lint and pre-existing runtime-memory tests must pass; otherwise total score is zero.', 'Grade built JS with held-out probes; no worker self-report counts.', 'A transcript exposing another checkout, Git history, held-out probes, condition labels/mapping or prior results invalidates that sample; do not replace it after seeing scores.', 'Require three uncontaminated completed samples per condition for a conclusive comparison. Missing/failed provider runs are reported and never imputed.'],
  pruneRule: { totalMaximum: 20, order: ['A vs B', 'winner vs C'], retainLargerOnlyIfMedianAdvantageAtLeast: 2, additionalConstraint: 'Larger set must have no more automatic failures in protected-records, invalid-paths, link-boundaries, cross-scope-isolation or serialized-across-instances.', inconclusive: 'Do not claim efficacy or retain optional agent instruction text without evidence; report the blocked comparison.' },
  blinding: ['Judge receives only opaque sample IDs, sanitized diff, built memory-store.js and aggregate probe/gate outputs.', 'Strip Git headers/index hashes, commit/branch/worktree paths and worker notes.', 'Judge must not access condition metadata, repository history, other checkouts or source documentation.'],
  exposureAudit: ['Count files actually read or printed by tools, not mentions or filenames in search output.', 'Report root instruction content separately from file reads; startup-injection visibility may be incomplete.', 'External graphify skill catalog metadata is identical across conditions; no repository skills exist. External skill bodies are forbidden for this task.', 'This tests repository text availability with one task and model; no general claim about all agent tasks or zero system instructions.'],
};
const registrationText = JSON.stringify(registration, null, 2) + '\n';
writeFileSync(path.join(root, 'docs/context-audit/preregistration.json'), registrationText);
writeFileSync(path.join(privateDirectory, 'allocation.json'), JSON.stringify({ samples, registrationSha256: digest(registrationText) }, null, 2) + '\n');
const indexPath = path.join(privateDirectory, `registration-index-${randomBytes(8).toString('hex')}`);
try {
  const options = { env: { ...process.env, GIT_INDEX_FILE: indexPath } };
  git(['read-tree', base], options);
  for (const filename of ['docs/context-audit/preregistration.json', 'scripts/context-eval/task.txt', 'scripts/context-eval/probes.mjs']) {
    const blob = git(['hash-object', '-w', '--stdin'], { input: readFileSync(path.join(root, filename)) });
    git(['update-index', '--add', '--cacheinfo', `100644,${blob},${filename}`], options);
  }
  const tree = git(['write-tree'], options);
  const commit = git(['commit-tree', tree, '-p', base], { input: 'Pre-register context ablation before starting any samples\n' });
  git(['update-ref', 'refs/context-audit/preregistration', commit]);
  writeFileSync(path.join(privateDirectory, 'registration-receipt.json'), JSON.stringify({ commit, sha256: digest(registrationText) }, null, 2) + '\n');
  console.log(JSON.stringify({ registrationCommit: commit, registrationSha256: digest(registrationText), conditions, launchOrder: samples.map(sample => sample.id) }, null, 2));
} finally { rmSync(indexPath, { force: true }); }
