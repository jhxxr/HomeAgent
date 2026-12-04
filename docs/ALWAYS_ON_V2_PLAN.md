# HomeAgent v2.0 完整重构工程方案：五原语休眠控制面 + 本地多引擎 CLI 编排 + 随身 Agent 联邦

本方案面向 [jhxxr/HomeAgent](https://github.com/jhxxr/HomeAgent) 仓库（Node.js 24 LTS、TypeScript strict、Express 5、内置 `node:sqlite` WAL、双包 `homeagent-server` + `homeagent-runner`），彻底移除旧版被动的 `AGENT_DISPATCH` 多角色工单认领机制，将其重塑为结合 [Anthropic《Building always-on agents》](https://claude.com/resources/articles/building-always-on-agents) 五大核心原语与**本地多引擎 CLI 原位直驱**的个人自主研发底座。

## 一、总体架构定型与重构边界

### 1.1 三层联邦职责划分

| 层级 | 运行位置与组件 | 核心职责 | 严禁越界事项 |
| :--- | :--- | :--- | :--- |
| **第一层：随身意图入口** | [Grok Bot](https://www.getautomata.app/blog/meta-muse-vs-grok-bot)、[Meta Muse](https://www.mindstudio.ai/blog/ai-personal-agents-2026)、微信/企微网关、Web 面板 | 接收自然语言模糊指令、展示异步结果卡片、转发人工“批准/拒绝”指令 | 严禁直接跨公网逐行读写本地代码文件；不在聊天流里同步干等长耗时任务 |
| **第二层：五原语控制面** | 云端/家庭中枢 `homeagent-server`（Express 5 + `node:sqlite` WAL） | 维护 `events` 幂等队列、`timers` 调度、`sessions` 索引、`deferred_calls` 审批门控与 `outbox` 投递；对外提供 5 个粗粒度委托 `/mcp` 接口 | **严禁在 Server 进程内直接内置重型编码 CLI 跨网改本地代码**；纯云端算力一律通过并排部署同构的 `cloud-runner` 容器提供 |
| **第三层：原位执行节点** | 被控开发机 `homeagent-runner`（Windows `taishi` / Linux `llcc` / 云端旁路容器） | 维持出站加密 WSS 长连接；自动准备隔离 `git worktree`；通过 `child_process.spawn` JSON 管道直接操作本机已登录官方 OAuth 的 **Claude Code**、**Codex**、**Pi**；用 Job Object / 进程组兜底回收 | 严禁使用 `node-pty` 刮终端彩色字符；严禁以 `root` 或 `LocalSystem` 启动导致丢失用户级 OAuth 登录态 |

### 1.2 为什么这套分工是 2026 年最优解

1. **合规吃满包月 OAuth 额度**：2026 年 4 月起，[Anthropic 已正式封禁第三方自研框架提取 Claude Pro/Max 的 OAuth 令牌直连 API](https://kersai.com/anthropic-killed-third-party-claude-access-heres-every-workaround-that-still-works/)，Google 也明令禁止第三方套壳复用 Gemini CLI 登录态（详见 [oh-my-pi Issue #12487 合规边界汇总](https://github.com/can1357/oh-my-pi/issues/12487)）。由 `homeagent-runner` 在你自己的机器上直接调用官方原版 `claude` 与 `codex` 二进制进程，使用的是官方客户端自身的合法登录态，既零额外 API 账单又无封号风险。
2. **零网络损耗发挥满血原生工具链**：`claude`、`codex`、`pi` 在项目本地运行，100% 发挥毫秒级本地 `ripgrep`、原生文件补丁、`CLAUDE.md` / `AGENTS.md` 自动发现与本机编译/GPU 环境；跨网只传输首尾两条控制消息与精简进度帧。
3. **补齐单机 CLI 缺失的持久化神经系统**：单机 CLI 只有“单次对话循环”，没有持久化 Webhook 队列、自设跨重启闹钟、零内存占用的手机挂起审批和跨引擎共享记忆——这五件事全部由 `homeagent-server` 的五原语表接管。

### 1.3 现有 `jhxxr/HomeAgent` 仓库删改保留清单

| 现有路径 / 模块 | 改造动作 | 具体说明 |
| :--- | :--- | :--- |
| `src/runner/` 出站 WSS、重连与配对鉴权 | **原样保留** | 继续保持零入站端口出站连接与设备级凭证隔离 |
| `runtime/` Windows Job Object 与 Linux 进程监管 | **原样保留并复用** | 直接挂载到 `claude` / `codex` / `pi` 子进程上，确保任务取消或断连时整棵编译/测试孙进程树干净退出（见 [HomeAgent 安全策略](https://github.com/jhxxr/HomeAgent/security)） |
| `docs/REMOTE_ASSIST.md` 限时能力令牌机制 | **思想复用** | 将单次 10 分钟有效的 Bearer Capability 设计（见 [REMOTE_ASSIST.md](https://github.com/jhxxr/HomeAgent/blob/main/docs/REMOTE_ASSIST.md)）复用到高危命令审批恢复的单次命令摘要放行令牌 |
| `docs/AGENT_DISPATCH.md` 及对应工单代码 | **彻底删除** | 删除 `task_inbox`、`task_claim`、`task_update`、`task_block`、`task_submit`、`task_review` 以及 30 分钟租约续期和 `worker/supervisor/observer` 多角色耦合逻辑 |
| `src/server/runtime/`（新建目录） | **核心新增** | 实现 `inbox-worker.ts`、`timer-scheduler.ts`、`approval-gate.ts`、`outbox-dispatcher.ts` 与上游 5 工具委托 `/mcp` |
| `src/runner/harnesses/`（新建目录） | **核心新增** | 实现 `resolve-cli.ts`、`claude-adapter.ts`、`codex-adapter.ts`、`pi-adapter.ts`、`worktree-manager.ts` 及本地注入桥 `ha-local-bridge.ts` |
| `public/` 零构建原生 Web Dashboard | **精简重构** | 移除多列看板拖拽界面，改为三栏视图：**待批挂起卡片（含 Diff 预览与一键放行）**、**按项目分组的运行时间线**、**定时器与共享记忆检视器** |

## 二、精选参考项目与可抄模块指南

动手写代码前，可将以下 10 个参考项目作为本地对照库（均已核验协议方向与开源演进状态）：

| 类别 | 参考项目 / 规范 | 核心参考价值（具体抄哪一块） | HomeAgent 对它的改进与避坑 |
| :--- | :--- | :--- | :--- |
| **五原语架构原型** | [Anthropic: Building always-on agents](https://claude.com/resources/articles/building-always-on-agents) 及 [Omid Saffari 工程拆解](https://omidsaffari.com/blog/always-on-agents)、[Vanja Petreski 分布式模式分析](https://vanja.io/always-on-agents/) | 五原语（Inbox、Timers、Memory、Permissions、Outbox）标准职责边界、固定缓存前缀布局与 `Dreaming` 离线记忆整理思路 | 原文偏云端 API 直连；我们将其执行层替换为本地多 CLI 原位驱动以合法复用包月订阅 |
| **五原语单库参考** | [ShenSeanChen/waku-agent](https://ai-tldr.dev/tools/waku-agent/) | 单 SQLite 文件落地 Event Inbox、Timers、三类记忆与只读状态面板的极简表结构设计 | Waku 用 Python 单机跑模型 API；我们用 Node.js 24 `node:sqlite` + 出站 WSS 管理跨平台多台开发机 |
| **统一 Agent 协议** | [agentclientprotocol (ACP 官方仓库群)](https://github.com/orgs/agentclientprotocol/repositories) | 重点阅读 `claude-agent-acp`（2.8k stars）与 `codex-acp` 的 TypeScript 源码，学习如何把不同 CLI 的流式事件、会话恢复和权限拦截归一化 | OpenAI 已在 2026 年移除旧 `codex mcp-server`（见 [opencode #51646 说明](https://github.com/anomalyco/opencode/issues/51646)），全面转向 `app-server` / ACP；切勿再按旧教程写 `codex mcp-server` |
| **Codex 官方管道** | [openai/codex (`codex-rs/app-server`)](https://github.com/openai/codex/blob/main/codex-rs/app-server/README.md) 与 [Codex App Server 协议指南](https://gist.github.com/oneryalcin/ee2c27e2d8aa040da8fbe7eebcc2ecea) | `codex app-server --listen stdio://` 的完整握手（`initialize`）、线程恢复（`thread/resume`）与双向审批帧（`item/commandExecution/requestApproval`） | 补上 Windows 下全局 npm `.cmd` 垫片解析（避开 [codex-plugin-cc #32](https://github.com/openai/codex-plugin-cc/issues/32) 的 `ENOENT` 崩溃） |
| **Claude 无头管道** | [Claude Code Headless 官方文档](https://code.claude.com/docs/en/headless) 与 [OpenViking Agent Daemon](https://blog.openviking.ai/post/agent-runtime/) | `--input-format stream-json --output-format stream-json` 进程池驱动方式、信号退出码与 `CLAUDE_CODE_RESUME_INTERRUPTED_TURN=1` 中断续跑 | 避开部分版本 `--permission-prompt-tool stdio` 不触发回调的缺陷（见 [claude-code #34046](https://github.com/anthropics/claude-code/issues/34046)），统一改用 `--mcp-config` 挂载本地桥工具拦截 |
| **Pi 极简 RPC 底座** | [earendil-works/pi](https://github.com/earendil-works/pi)（[pi.dev](https://pi.dev/)）与 [oh-my-pi RPC 规范](https://github.com/can1357/oh-my-pi/blob/main/docs/rpc.md) | `pi --mode rpc --no-ui` 的逐行 JSONL 输入输出类型（`rpc-types.ts`）与多模型切换、会话树分叉设计 | 用 Pi 承接低成本夜间 `Dreaming` 记忆清洗与本地开源模型兜底任务 |
| **项目级常驻交互** | [leepokai/Codync](https://github.com/leepokai/Codync) | “一个项目目录对应一个常驻对话作用域（Scope）”的心智模型，以及手机端 `Allow once / Always allow / Deny` 极简审批卡片 | 补齐 Codync 缺失的 `follow_up` 自唤醒闹钟、零 Token 定时探针与 Grok Bot 上游 MCP 委托接口 |
| **本地订阅中继** | [slopus/happy](https://github.com/slopus/happy) | 本地 CLI 包装器与远程会话同步、用户在电脑终端随时无缝接管同一会话的体验设计 | 保持 HomeAgent 单体轻量化（无需重型原生 iOS/Android 客户端，直接靠 PWA WebPush + 企微/Telegram/Grok Bot 触达） |
| **多引擎元底座** | [omnigent-ai/omnigent](https://github.com/omnigent-ai/omnigent) | Meta-Harness 适配器接口分层，做到同一套安全策略下无缝切换 Claude、Codex、Pi | 结合 `.homeagent/MEMORY.md` 解决跨引擎切换时的上下文失忆问题 |
| **工作树隔离与守护** | [BloopAI/vibe-kanban](https://github.com/BloopAI/vibe-kanban) 与 [coder/agentapi](https://github.com/coder/agentapi) | Vibe Kanban 的自动 `git worktree` 生命周期管理；AgentAPI 对本地 CLI 状态机的 HTTP 暴露对比 | 放弃 AgentAPI 早期对交互终端的模拟方案，全线采用原生 JSON/RPC 流协议 |

## 三、五原语 SQLite WAL 完整表结构（`src/server/db/schema-v2.sql`）

保持 [HomeAgent 零外部数据库依赖传统](https://github.com/jhxxr/HomeAgent/blob/main/docs/OPEN_SOURCE.md)，使用 Node.js 24 内置 `node:sqlite` 开启 `PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;`：

```sql
-- 1. 在线/离线执行节点与本机可用 CLI 能力表
CREATE TABLE IF NOT EXISTS runners (
  id              TEXT PRIMARY KEY,              -- 例: 'taishi', 'llcc', 'cloud-box'
  display_name    TEXT NOT NULL,
  platform        TEXT NOT NULL,                 -- 'win32' | 'linux' | 'darwin'
  harnesses_json  TEXT NOT NULL DEFAULT '[]',    -- 例: [{"kind":"claude","version":"2.1.265"}]
  workspaces_json TEXT NOT NULL DEFAULT '{}',    -- 允许访问的命名项目路径映射: {"fbd2":"G:/FBD2"}
  online          INTEGER NOT NULL DEFAULT 0,
  last_seen_at    INTEGER NOT NULL
);

-- 2. 原语一：Event Inbox（唯一唤醒入口，幂等去重，按 scope_key 严格串行消费）
CREATE TABLE IF NOT EXISTS events (
  id              TEXT PRIMARY KEY,
  scope_key       TEXT NOT NULL,                 -- 格式: '<runner_id>:<project_slug>', 例 'taishi:fbd2'
  source          TEXT NOT NULL,                 -- 'mcp_delegate'|'user_ui'|'webhook'|'timer'|'runner_signal'|'approval'|'peer_handoff'
  dedupe_key      TEXT NOT NULL,                 -- 幂等键，防止网络重试或重复 Webhook 启动双份运行
  session_id      TEXT,                          -- 非空则续接已有会话；为空则新建干净会话
  preferred_cli   TEXT,                          -- 'claude' | 'codex' | 'pi' | NULL(默认按项目配置)
  payload_json    TEXT NOT NULL,                 -- 触发上下文与指令正文
  status          TEXT NOT NULL DEFAULT 'pending', -- 'pending' | 'running' | 'done' | 'failed' | 'cancelled'
  followup_depth  INTEGER NOT NULL DEFAULT 0,    -- 连续自唤醒深度计数，防死循环
  error_text      TEXT,
  created_at      INTEGER NOT NULL,
  started_at      INTEGER,
  finished_at     INTEGER,
  UNIQUE(source, dedupe_key)
);
CREATE INDEX IF NOT EXISTS idx_events_scope_queue
  ON events(scope_key, status, created_at);

-- 3. 会话指针表（真实长消息历史保存在 Runner 本地 CLI 自有会话中，Server 只存指针与摘要）
CREATE TABLE IF NOT EXISTS sessions (
  id                TEXT PRIMARY KEY,            -- Server 侧统一 run/session ID
  scope_key         TEXT NOT NULL,
  runner_id         TEXT NOT NULL REFERENCES runners(id),
  harness           TEXT NOT NULL,               -- 'claude' | 'codex' | 'pi'
  vendor_session_id TEXT,                        -- Claude session_id / Codex thread.id / Pi sessionPath
  worktree_path     TEXT NOT NULL,               -- Runner 上的实际工作目录或隔离 worktree 路径
  branch_name       TEXT,
  status            TEXT NOT NULL DEFAULT 'idle',-- 'idle' | 'running' | 'waiting_approval' | 'archived'
  turn_count        INTEGER NOT NULL DEFAULT 0,
  last_summary      TEXT,
  last_diff_stat    TEXT,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_scope_status
  ON sessions(scope_key, status, updated_at DESC);

-- 4. 原语二：Timers（主动一次性自唤醒 follow_up + 带零 Token 预检的周期 schedule）
CREATE TABLE IF NOT EXISTS timers (
  id              TEXT PRIMARY KEY,
  scope_key       TEXT NOT NULL,
  kind            TEXT NOT NULL,                 -- 'follow_up' | 'schedule'
  cron_expr       TEXT,                          -- schedule 专用，如 '30 8 * * *'
  session_id      TEXT REFERENCES sessions(id),  -- follow_up 专用：到期后唤醒原会话
  preferred_cli   TEXT,
  precheck_cmd    TEXT,                          -- 可选：Runner 本地零 Token 预检命令（输出未变则跳过唤醒）
  last_probe_hash TEXT,
  prompt          TEXT NOT NULL,
  followup_depth  INTEGER NOT NULL DEFAULT 0,
  next_run_at     INTEGER NOT NULL,
  enabled         INTEGER NOT NULL DEFAULT 1,
  created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_timers_due
  ON timers(enabled, next_run_at);

-- 5. 原语四核心：Deferred Tool Calls（原位挂起审批表，彻底取代旧版 task_block）
CREATE TABLE IF NOT EXISTS deferred_calls (
  id              TEXT PRIMARY KEY,
  session_id      TEXT NOT NULL REFERENCES sessions(id),
  event_id        TEXT NOT NULL REFERENCES events(id),
  scope_key       TEXT NOT NULL,
  harness         TEXT NOT NULL,
  tool_name       TEXT NOT NULL,
  tool_args_json  TEXT NOT NULL,
  cmd_digest      TEXT NOT NULL,                 -- SHA-256(tool_name + canonical_args + worktree_path)
  diff_preview    TEXT,
  risk_reason     TEXT NOT NULL,
  expires_at      INTEGER NOT NULL,              -- 强制过期时间戳（默认 +4 小时），绝不允许无限期有效
  decision        TEXT,                          -- NULL | 'approved' | 'rejected' | 'expired'
  decision_note   TEXT,
  decided_at      INTEGER,
  created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_deferred_pending
  ON deferred_calls(decision, expires_at);

-- 6. 原语五：Outbox（默认静默投递箱，收到目标渠道明确成功回执才标 sent）
CREATE TABLE IF NOT EXISTS outbox (
  id              TEXT PRIMARY KEY,
  scope_key       TEXT NOT NULL,
  session_id      TEXT,
  channel         TEXT NOT NULL,                 -- 'dashboard_push' | 'wecom' | 'telegram' | 'webhook_callback'
  kind            TEXT NOT NULL,                 -- 'outcome' | 'approval_card' | 'alert'
  dedupe_fingerprint TEXT,                       -- 48 小时内相同告警指纹去重，拒绝复读机轰炸
  payload_json    TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'queued',-- 'queued' | 'sent' | 'suppressed' | 'dead'
  retry_count     INTEGER NOT NULL DEFAULT 0,
  next_retry_at   INTEGER NOT NULL DEFAULT 0,
  created_at      INTEGER NOT NULL,
  sent_at         INTEGER
);
CREATE INDEX IF NOT EXISTS idx_outbox_dispatch
  ON outbox(status, next_retry_at);

-- 7. Scope 小时级熔断预算统计表
CREATE TABLE IF NOT EXISTS scope_usage_hourly (
  scope_key       TEXT NOT NULL,
  hour_bucket     INTEGER NOT NULL,              -- Math.floor(Date.now() / 3600000)
  runs_started    INTEGER NOT NULL DEFAULT 0,
  cost_usd_micros INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (scope_key, hour_bucket)
);
```

## 四、Server ↔ Runner 出站 WSS 协议定义（`src/shared/protocol-v2.ts`）

在现有 WSS 帧信封上扩展以下类型安全的双向消息，不向外部暴露任何底层文件同步细节：

```ts
export type HarnessKind = 'claude' | 'codex' | 'pi';

export interface InstalledHarnessInfo {
  kind: HarnessKind;
  executablePath: string;
  nodeScriptPath?: string; // Windows 下解析出的底层 JS 入口（规避 .cmd shell 注入）
  version: string;
}

// Runner -> Server 消息
export type RunnerToServerMsg =
  | {
      type: 'runner.hello';
      runnerId: string;
      platform: NodeJS.Platform;
      harnesses: InstalledHarnessInfo[];
      workspaces: Record<string, string>; // slug -> 本地绝对路径
    }
  | {
      type: 'run.init_ack';
      eventId: string;
      sessionId: string;
      vendorSessionId: string;
      worktreePath: string;
      branchName: string;
    }
  | {
      type: 'run.progress';
      eventId: string;
      sessionId: string;
      summary: string; // 单行工具动作摘要，供面板实时检视
    }
  | {
      // 由本地注入桥 ha-local-bridge 转发上来的原语调用
      type: 'run.bridge_request';
      requestId: string;
      eventId: string;
      sessionId: string;
      scopeKey: string;
      action:
        | { kind: 'set_followup'; delaySec: number; prompt: string }
        | { kind: 'delegate_peer'; targetHarness: HarnessKind; prompt: string }
        | { kind: 'send_outbox'; level: 'info' | 'warn' | 'critical'; title: string; body: string; fingerprint?: string }
        | { kind: 'ask_permission'; toolName: string; toolArgs: Record<string, unknown>; riskReason: string; diffPreview?: string };
    }
  | {
      type: 'run.finished';
      eventId: string;
      sessionId: string;
      vendorSessionId?: string;
      outcome: 'completed' | 'deferred' | 'failed' | 'cancelled';
      finalText: string;
      diffStat?: string;
      error?: string;
    }
  | {
      type: 'probe.result';
      probeId: string;
      exitCode: number;
      outputHash: string;
      tailPreview: string;
    };

// Server -> Runner 消息
export type ServerToRunnerMsg =
  | {
      type: 'run.execute';
      eventId: string;
      sessionId: string;
      scopeKey: string;
      projectSlug: string;
      harness: HarnessKind;
      vendorSessionId?: string;
      useIsolatedWorktree: boolean;
      prompt: string;
      // 若本次唤醒来自人工点击“批准”，下发一次性单命令放行摘要令牌
      oneShotApprovedDigest?: {
        cmdDigest: string;
        expiresAt: number;
      };
      maxTurns: number;
    }
  | {
      type: 'run.bridge_response';
      requestId: string;
      // ask_permission 在 45s 热等待内若人工直接点批则返回 allow；超时无响应则返回 defer 让 Runner 优雅停机休眠
      decision?: 'allow' | 'deny' | 'defer';
      ok: boolean;
      message?: string;
    }
  | {
      type: 'run.cancel';
      eventId: string;
      reason: string;
    }
  | {
      type: 'probe.exec';
      probeId: string;
      projectSlug: string;
      command: string;
      timeoutMs: number;
    };
```

## 五、Runner 端核心实现：本地无头拉起三大 CLI 与五原语桥接

### 5.1 跨平台 CLI 入口解析器（`src/runner/harnesses/resolve-cli.ts`）

在 Windows（如你的 `taishi` 开发机）上，通过 `npm i -g` 安装的 `codex` 和 `pi` 都是 `.cmd` 批处理包装脚本。直接调 `spawn('codex')` 会触发 `ENOENT`（见 [openai/codex-plugin-cc #32](https://github.com/openai/codex-plugin-cc/issues/32)），而盲目开启 `shell: true` 既存在参数注入隐患，又会让 `cmd.exe` 多包一层导致信号传递失真。下面这段解析器在 Runner 启动自检时直接剥离 `.cmd` 提取底层 JS 脚本并用 `process.execPath`（Node 自身）直驱：

```ts
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { HarnessKind, InstalledHarnessInfo } from '../../shared/protocol-v2.js';

export interface SpawnSpec {
  command: string;
  prefixArgs: string[];
}

export function resolveInstalledHarness(kind: HarnessKind): InstalledHarnessInfo | null {
  const binName = kind; // 'claude' | 'codex' | 'pi'
  try {
    const locator = process.platform === 'win32' ? 'where.exe' : 'which';
    const rawLines = execFileSync(locator, [binName], { encoding: 'utf8', timeout: 3000 })
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (rawLines.length === 0) return null;

    // Windows 优先匹配原生 .exe（例如官方安装器装的 claude.exe），其次匹配 .cmd
    const chosen =
      process.platform === 'win32'
        ? rawLines.find((p) => p.toLowerCase().endsWith('.exe')) ??
          rawLines.find((p) => p.toLowerCase().endsWith('.cmd')) ??
          rawLines[0]!
        : rawLines[0]!;

    let nodeScriptPath: string | undefined;
    if (process.platform === 'win32' && chosen.toLowerCase().endsWith('.cmd')) {
      // 解析 npm 生成的 .cmd 垫片中的 "%~dp0\node_modules\...\bin.js"
      const cmdBody = readFileSync(chosen, 'utf8');
      const match = cmdBody.match(/%~dp0\\([^\s"]+\.m?js)/i);
      if (match?.[1]) {
        const candidate = resolve(dirname(chosen), match[1]);
        if (existsSync(candidate)) nodeScriptPath = candidate;
      }
    }

    const spawnSpec = toSpawnSpec({ kind, executablePath: chosen, nodeScriptPath, version: '' });
    const verOut = execFileSync(spawnSpec.command, [...spawnSpec.prefixArgs, '--version'], {
      encoding: 'utf8',
      timeout: 5000,
    }).trim();

    return {
      kind,
      executablePath: chosen,
      nodeScriptPath,
      version: verOut.split(/\r?\n/)[0] ?? 'unknown',
    };
  } catch {
    return null;
  }
}

export function toSpawnSpec(info: InstalledHarnessInfo): SpawnSpec {
  if (info.nodeScriptPath) {
    return { command: process.execPath, prefixArgs: [info.nodeScriptPath] };
  }
  return { command: info.executablePath, prefixArgs: [] };
}
```

### 5.2 注入给本地 CLI 的五原语桥接服务（`src/runner/harnesses/ha-local-bridge.ts`）

这是把单机 CLI 变成 Always-On Agent 的关键粘合剂：Runner 本地监听一个随机回环 Unix Socket / Windows Named Pipe，在拉起 `claude`、`codex` 或 `pi` 时通过临时配置挂载这个极简 stdio MCP 进程。

这样一来：
- 本地 CLI 可以主动调 `ha_set_followup` 给自己定闹钟，然后立刻退出进程释放全部内存；
- Claude 改完代码可以主动调 `ha_delegate_peer` 让 Codex 在同一工作树接着做独立 Code Review；
- Claude 的 `--permission-prompt-tool mcp__ha_bridge__ha_permission_gate` 直接走这条稳定通道（完美绕开 [claude-code #34046](https://github.com/anthropics/claude-code/issues/34046) 中 `--permission-prompt-tool stdio` 的兼容坑）。

```ts
#!/usr/bin/env node
import { connect } from 'node:net';
import { createInterface } from 'node:readline';

// Runner 启动子进程时通过环境变量传入本地 IPC 管道地址与当前运行上下文
const ipcPath = process.env.HA_RUNNER_IPC_PATH!;
const eventId = process.env.HA_EVENT_ID!;
const sessionId = process.env.HA_SESSION_ID!;
const scopeKey = process.env.HA_SCOPE_KEY!;

function callRunnerIpc(action: Record<string, unknown>): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const sock = connect(ipcPath, () => {
      sock.write(JSON.stringify({ eventId, sessionId, scopeKey, action }) + '\n');
    });
    const rl = createInterface({ input: sock });
    rl.once('line', (line) => {
      sock.end();
      resolve(JSON.parse(line));
    });
    sock.once('error', reject);
  });
}

// 极简零依赖 JSON-RPC 2.0 MCP Server（仅暴露 4 个五原语协同工具）
const rl = createInterface({ input: process.stdin });
rl.on('line', async (raw) => {
  if (!raw.trim()) return;
  const msg = JSON.parse(raw);
  if (msg.method === 'initialize') {
    reply(msg.id, {
      protocolVersion: '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'ha_bridge', version: '2.0.0' },
    });
    return;
  }
  if (msg.method === 'tools/list') {
    reply(msg.id, {
      tools: [
        {
          name: 'ha_set_followup',
          description: '设定 delay_sec 秒后再次唤醒当前会话（用于等待编译、训练或部署后复查），调用后请直接结束本轮回复',
          inputSchema: {
            type: 'object',
            properties: {
              delay_sec: { type: 'number', minimum: 15, maximum: 86400 },
              prompt: { type: 'string' },
            },
            required: ['delay_sec', 'prompt'],
          },
        },
        {
          name: 'ha_delegate_peer',
          description: '在本轮结束后将同一工作树交由另一本地引擎接力（例如让 codex 对当前修改做独立审查）',
          inputSchema: {
            type: 'object',
            properties: {
              target_harness: { type: 'string', enum: ['claude', 'codex', 'pi'] },
              prompt: { type: 'string' },
            },
            required: ['target_harness', 'prompt'],
          },
        },
        {
          name: 'ha_send_outbox',
          description: '向用户的手机/面板/随身助理推送关键结论或异常告警；若例行检查一切正常请勿调用',
          inputSchema: {
            type: 'object',
            properties: {
              level: { type: 'string', enum: ['info', 'warn', 'critical'] },
              title: { type: 'string' },
              body: { type: 'string' },
              fingerprint: { type: 'string', description: '同类问题去重键，如 ci-fail-pr-42' },
            },
            required: ['level', 'title', 'body'],
          },
        },
        {
          name: 'ha_permission_gate',
          description: 'Claude --permission-prompt-tool 专用权限门控钩子',
          inputSchema: {
            type: 'object',
            properties: {
              tool_name: { type: 'string' },
              input: { type: 'object' },
            },
            required: ['tool_name', 'input'],
          },
        },
      ],
    });
    return;
  }
  if (msg.method === 'tools/call') {
    const { name, arguments: args } = msg.params;
    if (name === 'ha_permission_gate') {
      const res = await callRunnerIpc({
        kind: 'ask_permission',
        toolName: String(args.tool_name),
        toolArgs: (args.input ?? {}) as Record<string, unknown>,
        riskReason: `Claude 请求执行受控工具 ${String(args.tool_name)}`,
      });
      // Claude permission-prompt-tool 规范返回结构: behavior = 'allow' | 'deny'
      const allowed = res.decision === 'allow';
      reply(msg.id, {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              allowed
                ? { behavior: 'allow', updatedInput: args.input }
                : { behavior: 'deny', message: String(res.message ?? 'Action deferred for human approval') }
            ),
          },
        ],
      });
      return;
    }

    const actionMap: Record<string, Record<string, unknown>> = {
      ha_set_followup: { kind: 'set_followup', delaySec: Number(args.delay_sec), prompt: String(args.prompt) },
      ha_delegate_peer: { kind: 'delegate_peer', targetHarness: String(args.target_harness), prompt: String(args.prompt) },
      ha_send_outbox: {
        kind: 'send_outbox',
        level: String(args.level),
        title: String(args.title),
        body: String(args.body),
        fingerprint: args.fingerprint ? String(args.fingerprint) : undefined,
      },
    };
    const res = await callRunnerIpc(actionMap[name]!);
    reply(msg.id, {
      content: [{ type: 'text', text: JSON.stringify(res) }],
    });
  }
});

function reply(id: unknown, result: unknown): void {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}
```

### 5.3 三大本地引擎适配器（Claude / Codex / Pi）

#### （1）Claude Code 适配器（`src/runner/harnesses/claude-adapter.ts`）

采用官方 `stream-json` 管道（参考 [Claude Code 无头文档](https://code.claude.com/docs/en/headless)）。当遇到需要挂起等人工审批的高危操作时，`ha_permission_gate` 返回 `defer` 信号，Runner 立即给 `claude` 发送 `SIGINT` 优雅收尾（不留僵尸进程、零资源占用），下次人工点批准后携带 `--resume <vendorSessionId>` 与 `CLAUDE_CODE_RESUME_INTERRUPTED_TURN=1` 无缝续跑：

```ts
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { toSpawnSpec, type InstalledHarnessInfo } from './resolve-cli.js';

export async function runClaudeTurn(opts: {
  harnessInfo: InstalledHarnessInfo;
  worktreePath: string;
  bridgeScriptPath: string;
  ipcPath: string;
  eventId: string;
  sessionId: string;
  scopeKey: string;
  vendorSessionId?: string;
  prompt: string;
  maxTurns: number;
  registerProcessTree: (pid: number) => void; // 对接 HomeAgent 现有 Windows Job Object / Linux 进程组
  onInitSession: (vendorId: string) => void;
  onProgress: (summary: string) => void;
  wasDeferredRef: { deferred: boolean };
}): Promise<{ vendorSessionId: string; finalText: string; deferred: boolean }> {
  const spec = toSpawnSpec(opts.harnessInfo);
  const mcpConfig = JSON.stringify({
    mcpServers: {
      ha_bridge: {
        command: process.execPath,
        args: [opts.bridgeScriptPath],
        env: {
          HA_RUNNER_IPC_PATH: opts.ipcPath,
          HA_EVENT_ID: opts.eventId,
          HA_SESSION_ID: opts.sessionId,
          HA_SCOPE_KEY: opts.scopeKey,
        },
      },
    },
  });

  const cliArgs = [
    ...spec.prefixArgs,
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--max-turns', String(opts.maxTurns),
    '--mcp-config', mcpConfig,
    '--permission-prompt-tool', 'mcp__ha_bridge__ha_permission_gate',
    '--allowedTools', 'Read,Glob,Grep,mcp__ha_bridge__ha_set_followup,mcp__ha_bridge__ha_delegate_peer,mcp__ha_bridge__ha_send_outbox',
    ...(opts.vendorSessionId ? ['--resume', opts.vendorSessionId] : []),
  ];

  const proc = spawn(spec.command, cliArgs, {
    cwd: opts.worktreePath,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      CLAUDE_CODE_RESUME_INTERRUPTED_TURN: '1',
    },
  });
  if (proc.pid) opts.registerProcessTree(proc.pid);

  let vendorId = opts.vendorSessionId ?? '';
  let finalText = '';

  const rl = createInterface({ input: proc.stdout });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    try {
      const evt = JSON.parse(line);
      if (evt.type === 'system' && evt.subtype === 'init' && evt.session_id) {
        vendorId = evt.session_id;
        opts.onInitSession(vendorId);
      } else if (evt.type === 'assistant' && Array.isArray(evt.message?.content)) {
        for (const block of evt.message.content) {
          if (block.type === 'tool_use') opts.onProgress(`调用工具: ${block.name}`);
          if (block.type === 'text') finalText = block.text;
        }
      } else if (evt.type === 'result') {
        if (typeof evt.result === 'string' && evt.result) finalText = evt.result;
        proc.stdin.end();
      }
    } catch {
      // 忽略非 JSON 杂讯行
    }
  });

  // 写入本轮用户消息
  proc.stdin.write(
    JSON.stringify({
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: opts.prompt }] },
    }) + '\n'
  );

  await new Promise<void>((resolve, reject) => {
    proc.once('exit', () => resolve());
    proc.once('error', reject);
  });

  return { vendorSessionId: vendorId, finalText, deferred: opts.wasDeferredRef.deferred };
}
```

#### （2）OpenAI Codex 适配器（`src/runner/harnesses/codex-adapter.ts`）

直接驱动 `codex app-server --listen stdio://`（参考 [Codex App Server 官方说明](https://github.com/openai/codex/blob/main/codex-rs/app-server/README.md) 与 [Lizard 协议实测记录](https://lizard.build/blog/codex-app-server)）。注意线上消息省略 `"jsonrpc":"2.0"` 头，并开启 `requiredHumanApproval: true` 原生接收命令与文件修改审批帧：

```ts
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { toSpawnSpec, type InstalledHarnessInfo } from './resolve-cli.js';

export async function runCodexTurn(opts: {
  harnessInfo: InstalledHarnessInfo;
  worktreePath: string;
  bridgeScriptPath: string;
  ipcPath: string;
  eventId: string;
  sessionId: string;
  scopeKey: string;
  vendorThreadId?: string;
  prompt: string;
  registerProcessTree: (pid: number) => void;
  onApprovalGate: (toolName: string, args: Record<string, unknown>) => Promise<'allow' | 'deny' | 'defer'>;
  onProgress: (summary: string) => void;
}): Promise<{ vendorSessionId: string; finalText: string; deferred: boolean }> {
  const spec = toSpawnSpec(opts.harnessInfo);
  const proc = spawn(
    spec.command,
    [
      ...spec.prefixArgs,
      '-c', `mcp_servers.ha_bridge.command="${process.execPath.replace(/\\/g, '/')}"`,
      '-c', `mcp_servers.ha_bridge.args=["${opts.bridgeScriptPath.replace(/\\/g, '/')}"]`,
      'app-server',
      '--listen', 'stdio://',
    ],
    {
      cwd: opts.worktreePath,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        HA_RUNNER_IPC_PATH: opts.ipcPath,
        HA_EVENT_ID: opts.eventId,
        HA_SESSION_ID: opts.sessionId,
        HA_SCOPE_KEY: opts.scopeKey,
      },
    }
  );
  if (proc.pid) opts.registerProcessTree(proc.pid);

  let reqSeq = 1;
  const pending = new Map<number, (res: any) => void>();
  let finalText = '';
  let deferred = false;
  let turnDoneResolve!: () => void;
  const turnDone = new Promise<void>((r) => { turnDoneResolve = r; });

  const rpcCall = (method: string, params: Record<string, unknown>) =>
    new Promise<any>((resolve) => {
      const id = reqSeq++;
      pending.set(id, resolve);
      proc.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    });

  const rl = createInterface({ input: proc.stdout });
  rl.on('line', async (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);

    // 1. 响应客户端发出的请求
    if (typeof msg.id === 'number' && !msg.method && pending.has(msg.id)) {
      pending.get(msg.id)!(msg.result ?? msg.error);
      pending.delete(msg.id);
      return;
    }

    // 2. 拦截 Codex App Server 发来的双向审批请求
    if (msg.method === 'item/commandExecution/requestApproval' || msg.method === 'item/fileChange/requestApproval') {
      const decision = await opts.onApprovalGate(msg.method, msg.params ?? {});
      if (decision === 'defer') {
        deferred = true;
        proc.stdin.write(JSON.stringify({ id: msg.id, result: { decision: 'cancel' } }) + '\n');
        turnDoneResolve();
        return;
      }
      proc.stdin.write(
        JSON.stringify({ id: msg.id, result: { decision: decision === 'allow' ? 'accept' : 'decline' } }) + '\n'
      );
      return;
    }

    // 3. 收集流式消息与回合完成通知
    if (msg.method === 'item/agentMessage/delta' && typeof msg.params?.delta === 'string') {
      finalText += msg.params.delta;
    } else if (msg.method === 'item/started' && msg.params?.item?.type) {
      opts.onProgress(`Codex 执行: ${String(msg.params.item.type)}`);
    } else if (msg.method === 'turn/completed') {
      turnDoneResolve();
    }
  });

  await rpcCall('initialize', {
    clientInfo: { name: 'homeagent-runner', version: '2.0.0' },
    capabilities: { experimentalApi: true, requiredHumanApproval: true },
  });

  const threadRes = opts.vendorThreadId
    ? await rpcCall('thread/resume', { threadId: opts.vendorThreadId, excludeTurns: true })
    : await rpcCall('thread/start', { cwd: opts.worktreePath });
  const threadId = String(threadRes?.thread?.id ?? opts.vendorThreadId);

  await rpcCall('turn/start', {
    threadId,
    input: [{ type: 'text', text: opts.prompt }],
  });

  await turnDone;
  proc.kill();
  return { vendorSessionId: threadId, finalText, deferred };
}
```

#### （3）Pi Agent 适配器（`src/runner/harnesses/pi-adapter.ts`）

采用 `pi --mode rpc --no-ui` 逐行 JSONL 协议（参考 [oh-my-pi RPC 规范](https://github.com/can1357/oh-my-pi/blob/main/docs/rpc.md)）：

```ts
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { toSpawnSpec, type InstalledHarnessInfo } from './resolve-cli.js';

export async function runPiTurn(opts: {
  harnessInfo: InstalledHarnessInfo;
  worktreePath: string;
  sessionFilePath?: string;
  prompt: string;
  registerProcessTree: (pid: number) => void;
  onProgress: (summary: string) => void;
}): Promise<{ vendorSessionId: string; finalText: string; deferred: boolean }> {
  const spec = toSpawnSpec(opts.harnessInfo);
  const args = [
    ...spec.prefixArgs,
    '--mode', 'rpc',
    '--no-ui',
    ...(opts.sessionFilePath ? ['--session', opts.sessionFilePath] : []),
  ];

  const proc = spawn(spec.command, args, {
    cwd: opts.worktreePath,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, PI_NO_TITLE: '1' },
  });
  if (proc.pid) opts.registerProcessTree(proc.pid);

  let sessionFile = opts.sessionFilePath ?? '';
  let finalText = '';

  await new Promise<void>((resolve, reject) => {
    const rl = createInterface({ input: proc.stdout });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      const evt = JSON.parse(line);
      if (evt.type === 'ready') {
        if (evt.sessionFile) sessionFile = String(evt.sessionFile);
        proc.stdin.write(JSON.stringify({ id: 'turn_1', type: 'prompt', message: opts.prompt }) + '\n');
      } else if (evt.type === 'tool_execution_start') {
        opts.onProgress(`Pi 调用工具: ${String(evt.toolName ?? 'tool')}`);
      } else if (evt.type === 'message_update' && typeof evt.text === 'string') {
        finalText = evt.text;
      } else if (evt.type === 'agent_end' || (evt.type === 'response' && evt.id === 'turn_1')) {
        proc.stdin.end();
        resolve();
      }
    });
    proc.once('error', reject);
  });

  return { vendorSessionId: sessionFile, finalText, deferred: false };
}
```

## 六、Server 端五原语协同、跨引擎共享记忆与上游联邦 `/mcp`

### 6.1 两段式原位挂起审批（热等待 45 秒 + 冷冻结 0 开销）

当 Runner 上的本地 CLI 触发高危动作（如 `git push`、修改 `worktree` 之外的宿主机配置、安装系统包）并上报 `ask_permission` 时，`homeagent-server` 采用**热冷两段式处理**：

1. **前 45 秒热等待**：立即向 Dashboard WebSocket 和手机推送审批卡片。如果你正好在看手机，45 秒内点下「批准」，Server 直接回传 `decision: 'allow'`，本地 CLI 进程毫不停顿继续往下跑。
2. **超过 45 秒自动转冷冻结（Deferred Tool Call）**：若你在睡觉或开会未响应，Server 将请求持久化至 `deferred_calls` 表（写入 `cmd_digest` 与默认 `+4h` 的 `expires_at`），并回传 `decision: 'defer'`。Runner 收到后优雅终止本地 CLI 子进程，**做到等待期 0 Token、0 内存、0 悬空进程，且立即释放 `ScopeWorker` 处理别的事件**。
3. **事后点击恢复**：4 小时内你在手机或 Grok Bot 里点下批准，Server 校验 `Date.now() < expires_at` 后生成一条 `source = 'approval'` 的事件写入 `events`，携带 `oneShotApprovedDigest` 下发给 Runner。Runner 用 `--resume` / `thread/resume` 拉起原会话，当本地 CLI 重试同一高危动作且 `cmd_digest` 精确匹配时自动放行一次。

### 6.2 跨引擎共享记忆目录约定（解决 Claude / Codex / Pi 切换失忆）

为了避免 Claude 学到的教训锁死在 `~/.claude` 里导致 Codex 审代码时重踩一遍坑，Runner 在初始化项目工作区时自动维护以下仓库内结构（加入全局 `.gitignore` 或作为项目私有分支跟踪）：

| 路径 | 体积与读写规则 | 作用 |
| :--- | :--- | :--- |
| `.homeagent/MEMORY.md` | **硬上限 200 行且 ≤ 25 KB**（超长拒绝写入） | 跨引擎总索引：记录构建测试命令、架构红线与二级笔记指针；由 Runner 自动注入或在 `CLAUDE.md` / `AGENTS.md` 中通过 `@.homeagent/MEMORY.md` 引用 |
| `.homeagent/env-gotchas.md` | 按需读取 | 本机环境踩坑记录（如特定 CUDA 路径、端口占用、虚拟环境激活方式） |
| `.homeagent/recent-alerts.md` | 滚动保留最近 48 小时 | 已推送过 Outbox 的告警指纹列表，彻底杜绝同一编译报错每隔半小时换个措辞重复打扰你 |
| 夜间 `Dreaming` 定时任务 | 每日凌晨 03:30 由 `timers` 触发 | 自动拉起一轮只读 `pi` 或 `codex` 会话，对照当天 `sessions` 摘要清理过期条目、合并重复经验 |

### 6.3 面向 Grok Bot / Meta Muse 的 5 个上游委托 `/mcp` 接口

砍掉原先暴露给远程客户端的繁杂底层工具后，`homeagent-server` 的 `/mcp` 端点（保留你现有的 OAuth 2.1 与 PAT 鉴权）只向上游个人助理暴露以下 **5 个高阶异步工具**：

| MCP 工具名 | 核心参数 | 行为与返回值 |
| :--- | :--- | :--- |
| `delegate_run` | `scope_key`, `prompt`, `harness?` (`claude`\|`codex`\|`pi`), `isolated_worktree?` (`true`) | 写入 `events` 表并立即返回 `{ run_id, status: "queued" }`，绝不阻塞手机端随身助理对话 |
| `steer_or_reply` | `run_id`, `message`, `harness?` | 向指定会话追加指令（甚至中途换另一个引擎接手同一 `worktree`），排入同一 `scope_key` 队列 |
| `resolve_approval` | `approval_id`, `decision` (`approve`\|`reject`), `note?` | 校验 TTL 后放行或驳回 `deferred_calls`，自动往 `events` 投递恢复运行事件 |
| `inspect_runs` | `scope_key?`, `run_id?`, `limit?` | 返回当前运行状态、最后几步工具摘要、`git diff --stat` 与待批挂起项 |
| `list_runners` | 无 | 返回所有配对机器（如 `taishi`、`llcc`、`cloud-box`）在线状态、已装 CLI 版本与绑定的项目别名 |

### 6.4 防失控五条硬护栏（写入 `src/server/runtime/limits.ts`）

| 护栏项 | 默认硬上限 | 触发后处置策略 |
| :--- | :--- | :--- |
| 单次唤醒最大工具轮数 `MAX_TURNS_PER_RUN` | `20` 轮 | 超限立即收尾保存 `vendor_session_id`，向 Outbox 发单条求助摘要，防止单测不过无限死磕 |
| 自唤醒闹钟最大链长 `MAX_FOLLOWUP_DEPTH` | 连续 `5` 次 | 防止模型用 `ha_set_followup(60)` 变相写成死循环；第 6 次自动挂起转人工确认（人工回复后归零） |
| 单项目每小时最大启动次数 `MAX_RUNS_PER_HOUR` | `12` 次 / Scope | 遭遇外部 Webhook 风暴时自动熔断该 Scope 队列并发送单条熔断通知 |
| 挂起审批强制过期时间 `DEFERRED_APPROVAL_TTL_MS` | `4 小时` | 定时清理器自动将超时未批项标为 `expired`，杜绝隔天误点“批准”把过期代码推上主分支 |
| 定时巡检零 Token 守门 `precheck_cmd` | 必配（针对高频巡检） | Runner 本地先跑轻量状态命令算 SHA-256，与 `last_probe_hash` 一致时 0 开销跳过，不拉起任何 CLI |

## 七、四步迁移验收路线与一键重构执行 Prompt

### 7.1 四阶段无痛切换顺序

1. **阶段 1（跑通 Runner 本地三引擎直驱）**：实现 `resolve-cli.ts`、`ha-local-bridge.ts` 与 `claude / codex / pi` 三个适配器，在本机用单元测试验证 Windows/Linux 下均可通过 JSON 管道发起对话、拿到 `vendorSessionId` 并在第二次调用时成功 `--resume` 续聊。
2. **阶段 2（替换 Server 数据库与事件循环）**：上线 `schema-v2.sql` 与 `ScopeWorker`，删除旧版 `AGENT_DISPATCH` 相关工具与租约代码，跑通 `events -> WSS run.execute -> Runner CLI -> outbox` 最小闭环。
3. **阶段 3（接通两段式挂起审批与定时器）**：接入 `TimerScheduler`（含 `precheck_cmd` 哈希对比）与 `deferred_calls` 45 秒热等待 / 冷冻结恢复链路，重做轻量三栏 Web 面板。
4. **阶段 4（开放上游联邦 `/mcp` 与夜间 Dreaming）**：将 `/mcp` 切换为 5 个委托工具，填入 Grok Bot 自定义 MCP 表单实测手机语音/文字派单，并开启 `.homeagent/MEMORY.md` 夜间整理定时任务。

### 7.2 可直接喂给本地 Claude Code / Codex 的重构执行 Prompt

把本方案文件保存为仓库内的 `docs/ALWAYS_ON_V2_PLAN.md` 后，你现在就可以在 `HomeAgent` 仓库根目录打开 Claude Code 或 Codex，直接粘贴下面这段任务指令让它开始第一阶段施工：

```text
请先完整阅读仓库现有的 package.json、src/ 目录结构、runtime/ 进程监管实现以及新建的设计规范 docs/ALWAYS_ON_V2_PLAN.md。

请切出新分支 feat/v2-always-on-runtime，严格遵循仓库现有的 Node.js 24 LTS、TypeScript strict、零多余第三方运行时依赖、内置 node:sqlite (WAL) 代码风格，按以下四个可验证里程碑逐步实施重构（每完成一步必须运行 npm run build 与对应测试通过后再进下一步）：

1. [清理与协议底座] 移除旧版 AGENT_DISPATCH 工单认领/续租/多角色评审工具代码；新建 src/server/db/schema-v2.sql 与 src/shared/protocol-v2.ts，编写 SQLite 迁移与幂等入队/串行取队单元测试。
2. [Runner 本地三引擎驱动] 在 src/runner/harnesses/ 下实现跨平台 resolve-cli.ts（处理 Windows .cmd 垫片且不开 shell:true）、本地 IPC 注入桥 ha-local-bridge.ts，以及 claude-adapter.ts、codex-adapter.ts、pi-adapter.ts，复用现有 Windows Job Object / Linux 进程组监管逻辑，并用 mock 子进程测试 JSONL/JSON-RPC 解析、会话续接与 SIGINT 挂起退出。
3. [Server 五原语运行时] 在 src/server/runtime/ 实现按 scope_key 串行的 ScopeWorker、支持 precheck_cmd 零开销哈希比对的 TimerScheduler、45 秒热等待转冷冻结（带 4 小时 TTL 与单次 cmd_digest 令牌）的 ApprovalGate，以及带 48 小时指纹去重的 OutboxDispatcher。
4. [联邦 MCP 与精简面板] 将 /mcp 端点收敛为 delegate_run、steer_or_reply、resolve_approval、inspect_runs、list_runners 五个异步委托工具，同步更新 public/ 原生三栏面板（待批卡片、运行时间线、记忆/定时器检视），最后运行完整 npm run verify 输出变更摘要。
```
