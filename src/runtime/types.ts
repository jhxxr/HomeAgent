/** Provider-neutral, persisted contracts for the event-driven runtime. */
import type { HarnessKind } from '../shared/protocol-v2.js';
export type { HarnessKind } from '../shared/protocol-v2.js';
export interface ToolCall { id: string; name: string; args: Record<string, unknown> }
export interface RuntimeMessage {
  role: 'user' | 'assistant' | 'tool';
  content: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
}
export interface RuntimeTool { name: string; description: string; inputSchema: Record<string, unknown> }
export interface DriverRequest { system: string; messages: RuntimeMessage[]; tools: RuntimeTool[]; signal?: AbortSignal; scopeKey?: string; sessionId?: string }
export interface DriverResponse { content: string; toolCalls: ToolCall[]; usage: { inputTokens: number; outputTokens: number } }
export interface LlmDriver { generate(request: DriverRequest): Promise<DriverResponse> }

export interface ScopeBinding {
  scopeKey: string; deviceId: string; projectId: string; enabled: boolean;
  allowWrites: boolean; allowExecution: boolean; allowGit: boolean; worktreeOnly: boolean;
  createdAt: number; updatedAt: number;
  rootHash?: string; permissionRevision?: number;
}
export interface RuntimeEvent {
  id: string; scopeKey: string; source: string; dedupeKey: string; sessionId: string | null;
  payload: Record<string, unknown>; runGroup?: string; status: 'pending' | 'running' | 'done' | 'failed';
  createdAt: number; startedAt: number | null; finishedAt: number | null; error: string | null;
}
export interface RuntimeSessionHarnessMetadata {
  harness?: HarnessKind;
  model?: string;
  vendorSessionId?: string;
  worktreePath?: string;
  branchName?: string;
  lastSummary?: string;
  lastDiffStat?: string;
  turnCount?: number;
  runnerId?: string;
}
export interface RuntimeSession {
  id: string; scopeKey: string; status: 'idle' | 'running' | 'waiting_approval';
  messages: RuntimeMessage[]; tokenEst: number; followupDepth: number; updatedAt: number;
  harness?: HarnessKind; model?: string; vendorSessionId?: string; worktreePath?: string; branchName?: string;
  lastSummary?: string; lastDiffStat?: string; turnCount?: number; runnerId?: string;
}
export interface ProbeCommand { executable: string; args: string[]; cwd?: string; timeoutMs?: number }
export interface RuntimeTimer {
  id: string; scopeKey: string; kind: 'follow_up' | 'schedule' | 'dreaming';
  cronExpr: string | null; intervalSec: number | null; sessionId: string | null;
  precheck: ProbeCommand | null; lastHash: string | null; nextRunAt: number;
  prompt: string; enabled: boolean; followupDepth: number;
}
export interface DeferredCall {
  id: string; scopeKey: string; sessionId: string; toolUseId: string; toolName: string;
  toolArgs: Record<string, unknown>; riskReason: string; preview: Record<string, unknown>;
  expiresAt: number; decision: 'approved' | 'rejected' | null;
  decisionNote?: string;
  state: 'pending' | 'resolved' | 'executing' | 'executed' | 'expired'; createdAt: number;
}
export interface OutboxItem {
  id: string; scopeKey: string; sessionId: string | null; channel: 'dashboard' | 'wecom' | 'telegram' | 'webpush';
  kind: 'outcome' | 'approval_card' | 'alert'; dedupeKey: string | null;
  payload: Record<string, unknown>; status: 'queued' | 'sending' | 'sent' | 'dead';
  retryCount: number; nextAttemptAt: number; createdAt: number; sentAt: number | null; error: string | null;
}
export interface RuntimeLimits {
  maxTurnsPerRun: number; maxFollowupsChain: number; hourlyScopeTokenCap: number;
  deferredApprovalTtlMs: number; memoryIndexLines: number; memoryIndexBytes: number;
  compactAtTokens: number; runTimeoutMs: number;
  maxRunsPerHour?: number;
  maxConcurrentRuns?: number; maxConcurrentRunsPerDevice?: number;
}
export interface RuntimeConfig {
  enabled: boolean; provider: 'disabled' | 'anthropic' | 'openai' | 'cli';
  model: string; baseUrl?: string; apiKey?: string; memoryDir: string; webhookSecret?: string;
  limits: RuntimeLimits; wecomWebhook?: string; telegramToken?: string; telegramChatId?: string;
  cliExecutable?: string; dreamingHour: number;
  executionMode?: 'local_cli' | 'legacy'; defaultHarness?: HarnessKind;
  safeTestAliases?: string[];
}
