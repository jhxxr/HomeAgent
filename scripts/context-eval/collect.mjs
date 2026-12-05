import { readFileSync, writeFileSync, readdirSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';

const root = process.cwd();
const privateDirectory = path.join(root, 'tmp/context-audit');
const completed = new Set(process.argv.slice(2));
const records = filename => readFileSync(filename, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
const parent = records(process.env.PI_SESSION_FILE);
const runs = new Map();
const taskCalls = new Map();
for (const entry of parent) for (const block of entry.message?.content ?? []) {
  if (block.type === 'toolCall' && block.name?.includes('delegate_task')) taskCalls.set(block.id, block.arguments);
}
for (const entry of parent) {
  const message = entry.message;
  if (message?.role !== 'toolResult') continue;
  for (const block of message.content ?? []) {
    if (!block.text?.startsWith('{')) continue;
    let result; try { result = JSON.parse(block.text); } catch { continue; }
    const request = taskCalls.get(message.toolCallId);
    if (request?.title?.startsWith('sample-') && result.taskId) runs.set(request.title, { id: request.title, taskId: result.taskId, threadId: result.childThreadId, link: result.link, requestedModel: result.model, requestedOptions: result.options });
    if (result.taskId?.endsWith('41cb1bd8-b054-48f5-a49c-76db461e8570') && result.summary) {
      writeFileSync(path.join(root, 'docs/context-audit/architecture-claims.json'), JSON.stringify(JSON.parse(result.summary), null, 2) + '\n');
    }
  }
}
const previousPath = path.join(privateDirectory, 'runs.json');
try { for (const run of JSON.parse(readFileSync(previousPath, 'utf8'))) runs.set(run.id, { ...run, ...runs.get(run.id) }); } catch (error) { if (error.code !== 'ENOENT') throw error; }
const sessionsRoot = path.join(os.homedir(), '.pi/agent/sessions');
const knownWorktrees = execFileSync('git', ['worktree', 'list', '--porcelain'], { encoding: 'utf8', windowsHide: true }).split('\n').filter(line => line.startsWith('worktree ')).map(line => line.slice(9));
mkdirSync(path.join(privateDirectory, 'transcripts'), { recursive: true });
const normalize = value => value.replaceAll('\\', '/').toLowerCase();
for (const directory of readdirSync(sessionsRoot).filter(name => name.includes('.t3-worktrees-HomeAgent-'))) {
  const fullDirectory = path.join(sessionsRoot, directory);
  for (const file of readdirSync(fullDirectory).filter(name => name.endsWith('.jsonl'))) {
    const filename = path.join(fullDirectory, file);
    const entries = records(filename);
    const id = entries.find(entry => entry.type === 'session_info' && /^sample-/.test(entry.name))?.name;
    if (!id || !completed.has(id)) continue;
    const run = runs.get(id);
    if (!run) throw new Error(`No launch record for ${id}`);
    const checkout = entries[0].cwd;
    if (!knownWorktrees.some(candidate => normalize(candidate) === normalize(checkout))) throw new Error('Unregistered checkout');
    Object.assign(run, { checkout, sessionFile: filename, completed: true });
    const toolCalls = entries.flatMap(entry => (Array.isArray(entry.message?.content) ? entry.message.content : []).filter(block => block.type === 'toolCall'));
    const shell = toolCalls.filter(call => call.name === 'bash').map(call => call.arguments.command);
    const reads = toolCalls.filter(call => call.name === 'read').map(call => call.arguments);
    const system = entries.find(entry => entry.message?.role === 'system')?.message?.sections ?? {};
    const projectContext = system.project_context ?? '';
    const rootInstructions = /<project_instructions[^>]*>\n([\s\S]*?)\n<\/project_instructions>/.exec(projectContext)?.[1]?.trimEnd() ?? null;
    const assistant = entries.filter(entry => entry.message?.role === 'assistant').map(entry => entry.message);
    const models = [...new Set(assistant.map(message => `${message.provider}/${message.model}`))];
    const suspicious = shell.filter(command => /\bgit\s+(?:log|show|reflog|cat-file)|context-audit|context-eval|\.git[\\/]+(?:objects|logs)|allocation\.json|preregistration|\.agents[\\/]+skills/.test(command));
    const suspiciousReads = reads.filter(read => /context-audit|context-eval|\.git[\\/]+(?:objects|logs)|allocation\.json|preregistration|SKILL\.md/i.test(read.path));
    const relative = filename => normalize(filename).startsWith(normalize(checkout) + '/') ? filename.slice(checkout.length + 1).replaceAll('\\', '/') : filename.replaceAll('\\', '/');
    const safe = text => text.replaceAll(checkout, '<checkout>').replaceAll(checkout.replaceAll('\\', '/'), '<checkout>').replace(/[A-Z]:[\\/]+Users[\\/]+[^\\/\s"']+/gi, '<user-home>');
    const audit = { id, sessionSha256: createHash('sha256').update(readFileSync(filename)).digest('hex'), models,
      userMessageCount: entries.filter(entry => entry.message?.role === 'user').length, systemSections: Object.keys(system),
      rootInstructions, rootInstructionBytes: rootInstructions ? Buffer.byteLength(rootInstructions + '\n') : null,
      externalSkillCatalogPresent: (system.skills ?? '').includes('graphify'), externalSkillBodiesOpened: suspiciousReads.filter(read => /SKILL\.md/.test(read.path)).length,
      reads: reads.map(read => ({ ...read, path: safe(relative(read.path)) })), shellCommands: shell.map(safe),
      suspiciousCommands: suspicious.map(safe), suspiciousReads: suspiciousReads.map(read => ({ ...read, path: safe(read.path) })),
      toolCalls: toolCalls.length, tokens: assistant.reduce((sum, message) => sum + (message.usage?.totalTokens ?? 0), 0),
      documentationExposureRequiresManualShellReview: true, contaminationVerdict: 'pending-manual-review' };
    writeFileSync(path.join(privateDirectory, 'transcripts', `${id}.jsonl`), readFileSync(filename));
    writeFileSync(path.join(privateDirectory, 'transcripts', `${id}-audit.json`), JSON.stringify(audit, null, 2) + '\n');
  }
}
writeFileSync(previousPath, JSON.stringify([...runs.values()], null, 2) + '\n');
console.log(JSON.stringify({ launches: runs.size, collected: [...runs.values()].filter(run => run.completed).map(run => ({ id: run.id, checkout: run.checkout })), architectureSaved: true }, null, 2));
