import { writeFile, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { z } from 'zod';
import { delegationToolDefinitions, delegationToolScopes } from '../dist/shared/delegation.js';
import { workspaceInputSchema, workspaceToolDefinitions, workspaceToolScopes, workCreateSchema, workRevisionSchema, workResultSchema, workDecisionAnswerSchema, workResumeSchema } from '../dist/shared/workspace.js';
import { toolDefinitions, toolScope } from '../dist/shared/tools.js';
import { runExecuteSchema, runInitAckSchema, runFinishedSchema, bridgeActionSchema } from '../dist/shared/protocol-v2.js';
import { defaultRuntimeLimits } from '../dist/runtime/config.js';
import { MEMORY_INDEX_MAX_BYTES, MEMORY_INDEX_MAX_LINES } from '../dist/shared/memory-limits.js';
import * as hardRuntimeLimits from '../dist/shared/runtime-limits.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const schema = value => z.toJSONSchema(value, { target: 'draft-7' });
const publicTools = [...delegationToolDefinitions.map(tool => ({ ...tool, requiredScope: delegationToolScopes[tool.name] })), ...workspaceToolDefinitions.map(tool => ({ ...tool, requiredScope: workspaceToolScopes[tool.name] }))];
const internalTools = toolDefinitions.map(tool => ({ ...tool, requiredScope: toolScope(tool.name) }));
const contract = {
  generatedFrom: ['src/shared/delegation.ts', 'src/shared/workspace.ts', 'src/shared/workspace-failure.ts', 'src/shared/tools.ts', 'src/shared/protocol-v2.ts', 'src/runtime/config.ts', 'src/shared/memory-limits.ts'],
  publicMcp: publicTools,
  administratorRunnerInternals: internalTools,
  workspace: { create: workspaceInputSchema(workCreateSchema), revision: workspaceInputSchema(workRevisionSchema), decisionAnswer: workspaceInputSchema(workDecisionAnswerSchema), resume: workspaceInputSchema(workResumeSchema), result: schema(workResultSchema) },
  runnerProtocol: { runExecute: schema(runExecuteSchema), runInitAck: schema(runInitAckSchema), runFinished: schema(runFinishedSchema), bridgeAction: schema(bridgeActionSchema) },
  defaultRuntimeLimits, hardRuntimeLimits, memoryIndexHardLimits: { bytes: MEMORY_INDEX_MAX_BYTES, lines: MEMORY_INDEX_MAX_LINES },
  behavioralValidation: ['tests/workspace-store.test.ts', 'tests/workspace-routing.test.ts', 'tests/workspace-report.test.ts', 'tests/workspace-runner.test.ts', 'tests/workspace-git.test.ts', 'tests/workspace-automation.test.ts', 'tests/workspace-acceptance.test.ts', 'tests/workspace-ui.test.ts', 'tests/architecture-contracts.test.ts', 'tests/delegation-mcp.test.ts', 'tests/protocol.test.ts', 'tests/runtime-memory.test.ts', 'tests/harness-worktree.test.ts', 'tests/permissions.test.ts', 'tests/runtime-security.test.ts'],
};
const text = JSON.stringify(contract, null, 2) + '\n';
const destination = path.join(root, 'docs/contracts.json');
if (process.argv.includes('--check')) {
  if (await readFile(destination, 'utf8') !== text) { console.error('docs/contracts.json is stale; run npm run contracts after building.'); process.exitCode = 1; }
  else console.log('Generated API, protocol and limit contracts match the code.');
} else {
  await writeFile(destination, text);
  console.log('Generated docs/contracts.json from validated code.');
}
