import { runClaudeTurn } from './claude-adapter.js';
import { runCodexTurn } from './codex-adapter.js';
import { runPiTurn } from './pi-adapter.js';
import type { HarnessTurnOptions, HarnessTurnResult } from './types.js';

export { runClaudeTurn, runCodexTurn, runPiTurn };
export { resolveInstalledHarness, resolveInstalledHarnesses, toSpawnSpec } from './resolve-cli.js';
export type { ResolveHarnessOptions } from './resolve-cli.js';
export type { HarnessTurnOptions, HarnessTurnResult, ApprovalDecision, HarnessKind, InstalledHarnessInfo, SpawnSpec } from './types.js';

export function runHarnessTurn(options: HarnessTurnOptions): Promise<HarnessTurnResult> {
  switch (options.harnessInfo.kind) {
    case 'claude': return runClaudeTurn(options);
    case 'codex': return runCodexTurn(options);
    case 'pi': return runPiTurn(options);
    default: return Promise.reject(new Error('Unsupported local harness'));
  }
}
