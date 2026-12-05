import { readFileSync, writeFileSync, mkdirSync, copyFileSync, existsSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { createHash } from 'node:crypto';

const root = process.cwd();
const auditDirectory = path.join(root, 'docs/context-audit');
const privateDirectory = path.join(root, 'tmp/context-audit/raw-claim-audits');
mkdirSync(privateDirectory, { recursive: true });
const read = filename => JSON.parse(readFileSync(filename, 'utf8'));
const raw = {};
const rawAuditHashes = {};
for (const name of ['architecture', 'domain', 'operator']) {
  const source = path.join(auditDirectory, `${name}-claims.json`), saved = path.join(privateDirectory, `${name}-claims.json`);
  if (existsSync(source)) copyFileSync(source, saved);
  raw[name] = read(saved);
  rawAuditHashes[name] = createHash('sha256').update(readFileSync(saved)).digest('hex');
}
const baseline = read(path.join(auditDirectory, 'inventory.json'));
const protectedPaths = new Set(baseline.files.filter(file => file.userModified).map(file => file.path));
const legal = new Set(baseline.files.filter(file => file.role === 'legal-attribution').map(file => file.path));
const preservedRecords = new Set([...protectedPaths, 'CHANGELOG.md', '.github/PULL_REQUEST_TEMPLATE.md', 'release/RELEASE_NOTES.md']);
const evidence = {};
const evidenceId = value => {
  const key = createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 12);
  evidence[key] = value; return key;
};
const disposition = (filename, classification) => {
  if (legal.has(filename)) return 'preserve-legal-attribution';
  if (protectedPaths.has(filename)) return 'preserve-pre-existing-operator-edit-and-record';
  if (preservedRecords.has(filename)) return 'preserve-human-record-or-review-communication';
  if (filename === 'AGENTS.md') return 'keep-common-irreducible-baseline-128-bytes';
  return classification === 'judgment' ? 'remove-original-long-form-text; retain-only-concise-operator-procedure-or-judgment' : 'delete-duplicated-prose; use-source-contract-or-behavioral-check';
};
const claims = [];
for (const document of raw.architecture.documents) for (const claim of document.claims) claims.push({
  path: document.path, startLine: claim.startLine, endLine: claim.endLine, classification: claim.classification,
  evidence: claim.evidence.map(id => evidenceId(raw.architecture.evidenceCatalog[id])), disposition: disposition(document.path, claim.classification),
  ...(claim.coverage ? { limitation: claim.coverage } : {}),
});
for (const name of ['domain', 'operator']) for (const claim of raw[name].claims) claims.push({
  path: claim.path, startLine: claim.startLine, endLine: claim.endLine, classification: claim.classification,
  evidence: [evidenceId(claim.evidence)], disposition: disposition(claim.path, claim.classification),
});
for (const filename of legal) if (!claims.some(claim => claim.path === filename)) claims.push({ path: filename,
  startLine: 1, endLine: readFileSync(path.join(root, filename), 'utf8').trimEnd().split('\n').length,
  classification: 'judgment', evidence: [evidenceId({ source: filename, reason: 'Redistribution and attribution obligations; not optional agent instruction text.' })], disposition: 'preserve-legal-attribution' });
claims.sort((a, b) => a.path.localeCompare(b.path) || a.startLine - b.startLine);
const counts = Object.fromEntries(['restates-code', 'mechanically-enforceable', 'judgment'].map(classification => [classification, claims.filter(claim => claim.classification === classification).length]));
const result = { version: 1, sourceCommit: baseline.sourceCommit ?? '58e48f7', sourceRangesReferTo: 'Original inventory SHA-256s, before pruning; not current line numbers.',
  rawAuditSha256: rawAuditHashes, definitions: raw.domain.methodology.classificationDefinitions,
  scope: 'Original tracked documentation, ignored generated release notes, and the new common root. Legal and operator-edited records are explicitly exempt from instruction ablation.',
  claimCount: claims.length, classificationCounts: counts, evidence, claims };
writeFileSync(path.join(auditDirectory, 'claims.json'), JSON.stringify(result) + '\n');
const files = baseline.files.map(file => {
  const content = readFileSync(path.join(root, file.path));
  const currentBytes = content.length;
  return { path: file.path, beforeBytes: file.bytes, beforeSha256: file.sha256, afterBytes: currentBytes,
    afterSha256: createHash('sha256').update(content).digest('hex'), role: file.role,
    preExistingUserEditPreserved: file.userModified ? file.sha256 === createHash('sha256').update(content).digest('hex') : null,
    claims: claims.filter(claim => claim.path === file.path).length,
    action: protectedPaths.has(file.path) ? 'untouched-operator-record' : legal.has(file.path) ? 'untouched-legal' : preservedRecords.has(file.path) ? 'untouched-human-record' : 'replace-long-form-with-checked-contracts-and-concise-operator-judgment',
    maxBytes: legal.has(file.path) || preservedRecords.has(file.path) ? null : 3500,
  };
});
files.push({ path: 'AGENTS.md', beforeBytes: 0, afterBytes: readFileSync('AGENTS.md').length, role: 'agent-instructions', maxBytes: 128, action: 'common-minimal-root' });
const tracked = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8', windowsHide: true }).split('\0').filter(Boolean);
const manifest = { version: 1, automaticInstructionFiles: ['AGENTS.md'], extraInstructionFilesAllowed: false, repositorySkills: 0,
  textPolicy: 'Byte budgets apply to optional active guidance. Legal obligations and operator-owned historical records are not prompt policy and remain intact.',
  originalTrackedMarkdownBytes: baseline.files.filter(file => file.path.endsWith('.md')).reduce((sum, file) => sum + file.bytes, 0),
  currentOriginalMarkdownBytes: files.filter(file => file.path.endsWith('.md')).reduce((sum, file) => sum + file.afterBytes, 0),
  currentMarkdownPaths: [...new Set(tracked.filter(filename => /\.md$/i.test(filename)))], files };
writeFileSync(path.join(auditDirectory, 'text-budget.json'), JSON.stringify(manifest, null, 2) + '\n');
for (const name of ['architecture', 'domain', 'operator']) rmSync(path.join(auditDirectory, `${name}-claims.json`), { force: true });
console.log(JSON.stringify({ claims: claims.length, counts, evidenceUnits: Object.keys(evidence).length, originalMarkdownBytes: manifest.originalTrackedMarkdownBytes, currentOriginalMarkdownBytes: manifest.currentOriginalMarkdownBytes, preservedOperatorEdits: files.filter(file => typeof file.preExistingUserEditPreserved === 'boolean').every(file => file.preExistingUserEditPreserved) }, null, 2));
