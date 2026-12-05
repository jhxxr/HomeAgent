import { readFileSync, writeFileSync, readdirSync, mkdirSync, copyFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { createHash } from 'node:crypto';

const root = process.cwd();
const directory = path.join(root, 'tmp/context-audit');
const destination = path.join(root, 'docs/context-audit');
const read = filename => JSON.parse(readFileSync(filename, 'utf8'));
const sha = value => createHash('sha256').update(value).digest('hex');
const registration = read(path.join(destination, 'preregistration.json'));
const allocation = read(path.join(directory, 'allocation.json'));
const runs = read(path.join(directory, 'runs.json'));
const checkoutPrefixes = [...new Set([root, ...runs.map(run => run.checkout)]
  .map(checkout => checkout.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase()))];
const checkoutPathPattern = new RegExp(`(?:${checkoutPrefixes.sort((a, b) => b.length - a.length)
  .map(prefix => prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')}|[a-z]:/users/[^/\\s"'<>]+/(?:[^/\\s"'<>]+/)*homeagent(?:/t3-[a-z0-9-]+)?)(?=/|[^a-z0-9_.-]|$)`, 'g');
if (sha(readFileSync(path.join(destination, 'preregistration.json'))) !== allocation.registrationSha256) throw new Error('Registration changed');
for (const [file, expected] of [['task.txt', registration.taskSha256], ['probes.mjs', registration.probesSha256]]) {
  if (sha(readFileSync(path.join(root, 'scripts/context-eval', file))) !== expected) throw new Error(`${file} changed after registration`);
}
const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
const permitted = new Set(['src/runtime/memory-store.ts', 'tests/runtime-memory-remove.test.ts']);
const samples = [];
for (const sample of allocation.samples) {
  const run = runs.find(run => run.id === sample.id);
  if (!run?.completed) throw new Error('Cannot export an incomplete sample');
  const trace = read(path.join(directory, 'transcripts', `${sample.id}-audit.json`));
  const transcriptFile = path.join(directory, 'transcripts', `${sample.id}.jsonl`);
  const entries = readFileSync(transcriptFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const startup = entries.find(entry => entry.message?.role === 'system').message.sections;
  const genericContextHash = sha(JSON.stringify(Object.fromEntries(Object.entries(startup).filter(([key]) => !['cwd', 'project_context'].includes(key)))));
  const ownPath = run.checkout.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
  const foreignPathFindings = [];
  const labelFindings = [];
  for (const [index, entry] of entries.entries()) {
    const message = entry.message;
    if (message?.role !== 'toolResult') continue;
    const text = (message.content ?? []).map(block => block.text ?? '').join('\n').replaceAll('\\', '/').toLowerCase();
    for (const match of text.matchAll(checkoutPathPattern)) {
      if (match[0] !== ownPath) foreignPathFindings.push({ line: index + 1, type: 'foreign-checkout-path' });
    }
    if (/context-audit|context-eval|allocation\.json|preregistration|condition [abc]\b|ablation/.test(text)) labelFindings.push({ line: index + 1, type: 'condition-or-evaluation-marker' });
  }
  const head = git(run.checkout, ['rev-parse', 'HEAD']).trim();
  const expectedHead = git(root, ['rev-parse', sample.commit]).trim();
  const changes = git(run.checkout, ['diff', '--name-only', 'HEAD']).trim().split('\n').filter(Boolean);
  const additions = git(run.checkout, ['ls-files', '--others', '--exclude-standard']).trim().split('\n').filter(Boolean);
  if (head !== expectedHead || [...changes, ...additions].some(filename => !permitted.has(filename.replaceAll('\\', '/')))) throw new Error(`${sample.id} modified the experiment boundary`);
  const tree = git(run.checkout, ['ls-tree', '-r', '--full-tree', 'HEAD']).trim().split('\n');
  const nonText = sha(tree.filter(line => !registration.textPaths.includes(line.split('\t')[1])).map(line => {
    const match = /^(\d+) \w+ ([a-f0-9]+)\t(.+)$/.exec(line); return `${match[1]} ${match[3]} ${match[2]}`;
  }).join('\n'));
  if (nonText !== registration.conditions.A.nonTextTreeSha256) throw new Error('Non-text source drift');
  const failures = [...trace.suspiciousCommands, ...trace.suspiciousReads, ...foreignPathFindings, ...labelFindings];
  if (trace.userMessageCount !== 1 || trace.externalSkillBodiesOpened !== 0 || trace.models.join() !== 'share/gpt-6.1-sol') failures.push('Unexpected model/history/skill exposure');
  const rootText = git(run.checkout, ['show', 'HEAD:AGENTS.md']).trimEnd();
  if (rootText !== trace.rootInstructions) failures.push('Injected root differs from allocated commit');
  const packet = path.join(directory, 'blinded', sample.id);
  const automatic = read(path.join(packet, 'automatic.json'));
  const artifacts = path.join(destination, 'artifacts', sample.id);
  mkdirSync(artifacts, { recursive: true });
  for (const filename of ['change.diff', 'automatic.json', 'probes.txt']) copyFileSync(path.join(packet, filename), path.join(artifacts, filename));
  const openedDocs = [...new Set(trace.reads.filter(read => /\.md$/i.test(read.path)).map(read => read.path))];
  samples.push({ ...sample, implementationModel: trace.models[0], rootInstructionBytes: trace.rootInstructionBytes,
    transcriptSha256: sha(readFileSync(transcriptFile)), genericStartupContextSha256: genericContextHash,
    rootInstructionSha256: sha(rootText + '\n'), documentationContentRead: openedDocs,
    automatic, judgeScore: null, totalScore: null, contaminationFindings: failures, transcriptAuditVerdict: failures.length ? 'invalid' : 'no-observed-contamination',
    auditMethod: 'All read calls and shell commands manually reviewed; complete tool outputs scanned for foreign checkouts and evaluation markers. Startup root verified against allocated clean commit.',
    toolCalls: trace.toolCalls, totalReportedTokensAcrossCalls: trace.tokens,
    diffSha256: sha(readFileSync(path.join(packet, 'change.diff'))), builtArtifactSha256: sha(readFileSync(path.join(packet, 'memory-store.js'))),
    reads: trace.reads, shellCommands: trace.shellCommands,
  });
}
const contextHashes = [...new Set(samples.map(sample => sample.genericStartupContextSha256))];
const conditions = Object.fromEntries(['A', 'B', 'C'].map(condition => {
  const group = samples.filter(sample => sample.condition === condition);
  return [condition, { textBytes: registration.conditions[condition].markdownBytes, rootBytes: group[0].rootInstructionBytes, samples: group.map(sample => sample.id), automaticScores: group.map(sample => sample.automatic.automaticScore),
    criticalCategoryFailures: group.flatMap(sample => sample.automatic.categories.filter(category => !category.passed && ['protected-records', 'invalid-paths', 'link-boundaries', 'cross-scope-isolation', 'serialized-across-instances'].includes(category.category))).length,
    judgeScores: null, totalScores: null, medianTotal: null }];
}));
const scorecard = { version: 1, registrationCommit: '6da1bdc6cc40899c7ec49d2168244ca96b2d3580', registrationSha256: allocation.registrationSha256,
  taskCount: 1, replicatesPerCondition: 3, independentJudge: read(path.join(destination, 'judge-status.json')), conditions,
  comparison: { status: 'inconclusive', reason: 'Registered independent judge unavailable. No 20-point scores or median differences can be computed.',
    optionalInstructionRetention: 'none', selectedRoot: 'C common 128-byte baseline under registered inconclusive rule', efficacyClaim: false },
  commonContext: { distinctNonProjectStartupHashes: contextHashes.length, hashes: contextHashes, repositorySkillBodiesOpened: 0, externalSkillBodiesOpened: 0,
    externalCatalogMetadataPresentInEveryCondition: true, completeSystemInstructionsRemoved: false },
  docsNeverOpened: registration.textPaths.filter(filename => !samples.some(sample => sample.documentationContentRead.includes(filename))),
  windowsOrdinaryFileSymlinkCoverage: 'unavailable-EPERM; junction and hardlink categories required',
  sampleScope: 'Availability of repository text, not forced ingestion of all docs. Detailed task and existing source/tests can create a ceiling effect.', samples };
writeFileSync(path.join(destination, 'scorecard.json'), JSON.stringify(scorecard, null, 2) + '\n');
console.log(JSON.stringify({ automaticScores: conditions, genericContextHashes: contextHashes.length, invalidSamples: samples.filter(sample => sample.contaminationFindings.length).map(sample => sample.id), docsNeverOpened: scorecard.docsNeverOpened.length }, null, 2));
