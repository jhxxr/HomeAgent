export const runtimeView = `<link rel="stylesheet" href="/assets/runtime.css">
<section id="console-view-runtime" class="runtime-page agent-page" data-console-panel="runtime" aria-label="Agent 会话" hidden>
  <div class="agent-shell">
    <aside class="agent-rail" aria-label="会话列表">
      <div class="agent-rail-head">
        <button id="agentNewChat" type="button" class="agent-new-chat">＋ 新对话</button>
        <label class="sr-only" for="agentSearch">搜索会话</label>
        <input id="agentSearch" type="search" class="agent-search" placeholder="搜索会话" autocomplete="off" spellcheck="false">
      </div>
      <div class="agent-rail-body">
        <p id="agentRailStatus" class="agent-rail-status" role="status" aria-live="polite">等待同步…</p>
        <div id="agentSessions" class="agent-sessions"><p class="agent-empty">加载会话…</p></div>
      </div>
      <div class="agent-rail-foot">
        <button id="runtimeManageScopes" type="button" class="agent-rail-button" aria-controls="runtimeScopeSetup" aria-expanded="false">绑定设备与项目</button>
      </div>
    </aside>

    <main class="agent-main">
      <header class="agent-head">
        <div class="agent-head-copy">
          <p class="agent-kicker"><span class="eyebrow">AGENT</span><span id="runtimeStatus" class="runtime-pill" role="status">等待同步</span></p>
          <h2 id="agentTitle">新对话</h2>
          <p id="agentSubtitle">选择设备与项目，然后交办一句话。</p>
        </div>
        <div class="agent-head-tools">
          <label class="agent-scope-picker" for="runtimeScope">范围
            <select id="runtimeScope" aria-describedby="runtimeScopeDescription"><option value="">等待范围数据…</option></select>
          </label>
          <button id="agentInspectorToggle" type="button" class="secondary" aria-controls="agentInspector" aria-expanded="true">面板</button>
        </div>
      </header>
      <p id="runtimeScopeDescription" class="agent-scope-note">先绑定一台设备与一个已有项目。</p>
      <p id="runtimeError" class="runtime-error" role="alert" hidden></p>
      <button id="runtimeRetry" type="button" class="secondary" hidden>重新同步运行时</button>

      <div id="agentThread" class="agent-thread" role="log" aria-live="polite" aria-label="对话记录" tabindex="0">
        <div class="agent-hero">
          <h2>要在 HomeAgent 中构建什么？</h2>
          <p>提交一句话，Runner 在本机调用已安装并登录的 CLI 执行，无需 Server 模型 API；需要你确认的操作会直接出现在对话里。</p>
          <div class="agent-suggestions" id="agentSuggestions">
            <button type="button" data-agent-suggestion="检查测试结果，只在失败时告诉我。">检查测试结果</button>
            <button type="button" data-agent-suggestion="阅读项目结构，总结架构与入口文件。">总结项目结构</button>
            <button type="button" data-agent-suggestion="查看当前 git 状态，说明未提交的改动。">查看未提交改动</button>
          </div>
        </div>
      </div>

      <form id="runtimeEventForm" class="agent-composer">
        <div class="agent-backing-controls" hidden>
          <label for="runtimeEventHarness">引擎</label>
          <select id="runtimeEventHarness" name="harness"><option value="">默认 / 沿用会话</option><option value="claude">Claude Code</option><option value="codex">Codex</option><option value="pi">Pi</option></select>
          <label for="runtimeEventModel">模型</label>
          <select id="runtimeEventModel" name="model"><option value="">CLI 默认</option></select>
          <label for="runtimeEventThinking">思考</label>
          <select id="runtimeEventThinking" name="thinking"><option value="">默认</option><option value="off">关</option><option value="minimal">最低</option><option value="low">低</option><option value="medium">中</option><option value="high">高</option><option value="xhigh">超高</option><option value="max">最大</option></select>
        </div>
        <label for="runtimeEventText" class="sr-only">用一句话提交事件</label>
        <textarea id="runtimeEventText" name="text" rows="3" maxlength="8000" required placeholder="描述任务…（Enter 发送，Shift + Enter 换行）" aria-describedby="runtimeEventHint"></textarea>
        <div class="agent-composer-bar">
          <button id="agentModelToggle" type="button" class="agent-composer-toggle agent-model-toggle" aria-controls="agentModelPicker" aria-expanded="false">默认模型 · 默认思考</button>
          <button id="agentAccessToggle" type="button" class="agent-composer-toggle agent-access-toggle" aria-controls="agentAccessPicker" aria-expanded="false">审批模式</button>
          <button id="runtimeEventSubmit" type="submit" disabled>发送</button>

          <div id="agentModelPicker" class="agent-picker agent-model-picker" role="region" aria-labelledby="agentModelPickerTitle" hidden>
            <h3 id="agentModelPickerTitle" class="sr-only">选择引擎、模型与思考等级</h3>
            <div class="agent-picker-layout">
              <section class="agent-picker-engines" aria-labelledby="agentEngineTitle">
                <h4 id="agentEngineTitle" class="agent-picker-title">引擎</h4>
                <div id="agentEngineChoices" class="agent-engine-choices">
                  <button type="button" data-agent-engine="" aria-pressed="true">默认 / 沿用</button>
                  <button type="button" data-agent-engine="claude" aria-pressed="false">Claude Code</button>
                  <button type="button" data-agent-engine="codex" aria-pressed="false">Codex</button>
                  <button type="button" data-agent-engine="pi" aria-pressed="false">Pi</button>
                </div>
              </section>
              <section class="agent-picker-models" aria-labelledby="agentModelListTitle">
                <h4 id="agentModelListTitle" class="agent-picker-title">模型</h4>
                <label for="agentModelSearch" class="sr-only">搜索模型名称、ID 或提供商</label>
                <input id="agentModelSearch" type="search" placeholder="搜索模型或提供商" autocomplete="off" spellcheck="false">
                <div id="agentModelChoices" class="agent-model-choices">
                  <button type="button" class="agent-model-choice" data-agent-model="" aria-pressed="true"><span class="agent-model-name">CLI 默认 / 沿用会话</span><span class="agent-model-provider">使用当前引擎的默认模型</span></button>
                </div>
              </section>
              <section class="agent-picker-thinking" aria-labelledby="agentThinkingTitle">
                <h4 id="agentThinkingTitle" class="agent-picker-title">思考等级</h4>
                <div id="agentThinkingChoices" class="agent-thinking-choices">
                  <button type="button" class="agent-thinking-choice" data-agent-thinking="" aria-pressed="true">默认</button>
                </div>
              </section>
            </div>
          </div>

          <div id="agentAccessPicker" class="agent-picker agent-access-picker" role="region" aria-labelledby="agentAccessPickerTitle" hidden>
            <h3 id="agentAccessPickerTitle" class="agent-picker-title">访问模式</h3>
            <div class="agent-access" role="radiogroup" aria-label="访问模式">
              <label for="runtimeAccessReadonly"><input type="radio" name="access" value="readonly" id="runtimeAccessReadonly"><span><strong>只读</strong><small>读取与分析，不修改项目</small></span></label>
              <label for="runtimeAccessWorktree"><input type="radio" name="access" value="worktree" id="runtimeAccessWorktree" checked><span><strong>审批模式</strong><small>按范围权限执行，需要时请求批准</small></span></label>
              <label for="runtimeAccessFull"><input type="radio" name="access" value="native_full" id="runtimeAccessFull" aria-describedby="agentAccessReason agentNativeWarning"><span><strong>完全访问</strong><small>引擎原生不受限模式；每次发送需确认</small></span></label>
            </div>
            <p id="agentAccessPill" class="runtime-pill" hidden></p>
            <p id="agentAccessReason" class="runtime-hint" role="status" aria-live="polite">完全访问仅在当前引擎与范围符合条件、且 Runner 本机明确启用时可用。</p>
            <p id="agentNativeWarning" class="agent-native-warning">完全访问不提供逐工具审批或沙箱；CLI 进程拥有当前系统账户的访问权限。工作目录沿用当前会话。</p>
          </div>
        </div>
        <p id="runtimeEventHint" class="runtime-hint">选择设备与项目后即可发送；Enter 发送，Shift + Enter 换行。</p>
        <p id="runtimeEventStatus" role="status" aria-live="polite"></p>
        <div class="agent-composer-footer">
          <details id="agentWorkspaceSettings" class="agent-workspace-settings">
            <summary>会话与工作区</summary>
            <div class="agent-workspace-controls">
              <label class="agent-session-target" for="runtimeEventSession">继续会话
                <select id="runtimeEventSession" name="sessionId"><option value="">新会话</option></select>
              </label>
              <label class="runtime-checkbox" for="runtimeEventIsolated"><input id="runtimeEventIsolated" name="isolatedWorktree" type="checkbox" checked>新会话使用隔离 worktree</label>
              <p class="runtime-hint">工作区选项仅影响新会话；继续会话保留已有工作目录。</p>
            </div>
          </details>
          <p id="runtimeSynced" class="agent-sync-note">仅在会话视图可见时每 5 秒同步</p>
        </div>
      </form>
    </main>

    <aside id="agentInspector" class="agent-inspector" aria-label="审批、记忆与定时器">
      <details id="runtimeScopeSetup" class="runtime-scope-setup agent-scope-setup"><summary>绑定设备与项目 · 自主权限</summary>
        <form id="runtimeScopeForm"><label>编辑范围<select id="runtimeScopeEdit"><option value="">新建绑定</option></select></label><div class="runtime-form-grid"><label>范围键<input name="scopeKey" required maxlength="125" pattern="[A-Za-z0-9_.\\-]{1,64}:[A-Za-z0-9_.:\\-]{1,120}" placeholder="例如 taishi:homeagent" autocomplete="off"></label><label>已有设备<select name="deviceId" id="runtimeScopeDevice" required></select></label><label>已有项目<select name="projectId" id="runtimeScopeProject" required></select></label></div>
          <fieldset class="runtime-rights"><legend>允许 Runner 自主执行的操作</legend><label><input type="checkbox" name="enabled" checked>启用此范围</label><label><input type="checkbox" name="allowWrites">写入文件</label><label><input type="checkbox" name="allowExecution">运行程序</label><label><input type="checkbox" name="allowGit">Git 写入与网络</label><label><input type="checkbox" name="worktreeOnly" checked>仅在 worktree 内写入</label></fieldset><p class="runtime-hint">使用 runner_id:project_slug；兼容已有 proj: / dev: 范围。默认仅允许读取，设备项目权限仍是执行上限；高风险操作需要单独批准。</p><div class="runtime-actions"><button type="submit" id="runtimeScopeSave">保存绑定</button><span id="runtimeScopeFormStatus" role="status" aria-live="polite"></span></div>
        </form>
      </details>

      <section class="agent-panel" aria-labelledby="runtimeApprovalsTitle">
        <div class="runtime-column-heading"><div><p class="eyebrow">HUMAN DECISIONS</p><h3 id="runtimeApprovalsTitle" tabindex="-1">待批准操作 <span id="runtimeApprovalCount" class="runtime-count">—</span></h3></div></div>
        <p class="runtime-hint">核对高风险命令、参数、工作树与 Diff。批准仅对本次命令有效，TTL 到期后失效。</p>
        <div id="runtimeApprovals" class="runtime-stack"><p class="runtime-empty">等待批准记录…</p></div>
      </section>

      <section class="agent-panel" aria-labelledby="runtimeMemoryTitle">
        <div class="runtime-column-heading"><div><p class="eyebrow">SHARED MEMORY</p><h3 id="runtimeMemoryTitle">共享记忆 · Server 镜像</h3></div><span id="runtimeMemoryDirty" class="runtime-pill is-warning" hidden>未保存</span></div><p id="runtimeMemoryOrigin" class="runtime-hint">当前页面读取与保存 Server 端的范围记忆镜像。保存 MEMORY.md 后，下一次运行会同步到 Runner 本地的 .homeagent/MEMORY.md；其他文件保留为 Server 笔记。切换范围保留当前页面中的草稿。</p>
        <label>已有文件<select id="runtimeMemoryFiles" aria-label="打开已有记忆文件"><option value="">选择文件…</option></select></label><form id="runtimeMemoryOpen" class="runtime-memory-open"><label>相对文件路径<input id="runtimeMemoryPath" value="MEMORY.md" maxlength="512" required autocomplete="off" spellcheck="false"></label><button type="submit" class="secondary">打开</button><button id="runtimeMemoryNew" type="button" class="secondary">新建</button></form>
        <label for="runtimeMemoryContent" class="sr-only">Server 记忆镜像内容</label><textarea id="runtimeMemoryContent" class="runtime-memory-content" rows="12" spellcheck="false" disabled aria-describedby="runtimeMemoryOrigin runtimeMemoryStats runtimeMemoryStatus"></textarea><p id="runtimeMemoryStats" class="runtime-meta">MEMORY.md 最多 200 行 / 25 KiB</p><p id="runtimeMemoryStatus" role="status" aria-live="polite"></p><div class="runtime-actions"><button id="runtimeMemorySave" type="button" disabled>保存 Server 镜像</button><button id="runtimeMemoryReload" type="button" class="secondary" disabled>重新读取</button></div>
      </section>

      <section class="agent-panel" aria-labelledby="runtimeTimersTitle">
        <div class="runtime-column-heading"><div><p class="eyebrow">WAKE ONLY WHEN NEEDED</p><h3 id="runtimeTimersTitle" tabindex="-1">定时器</h3></div></div><div id="runtimeTimers" class="runtime-stack"><p class="runtime-empty">等待计划记录…</p></div>
        <details class="runtime-timer-create"><summary>添加定时指令</summary><form id="runtimeTimerForm"><label>指令<textarea name="prompt" rows="2" required maxlength="8000" placeholder="例如：检查部署状态，仅在异常时通知。"></textarea></label><label>计划类型<select name="mode" id="runtimeTimerMode"><option value="interval">重复间隔</option><option value="cron">Cron 计划</option><option value="once">一次执行</option></select></label><label data-runtime-schedule="interval">间隔（秒）<input name="intervalSec" type="number" min="60" max="31536000" step="1" value="3600" required></label><label data-runtime-schedule="cron" hidden>Cron（分 时 日 月 星期）<input name="cronExpr" placeholder="0 9 * * *" maxlength="100" disabled></label><label data-runtime-schedule="once" hidden>本地执行时间<input name="nextRunAt" type="datetime-local" disabled></label><details><summary>变化探测（可选）</summary><p class="runtime-hint">先比较探测结果，仅变化时调用模型。每小时内重复执行的计划必须配置变化探测；程序仍受 Runner 执行权限限制。</p><label>探测程序<input name="precheckExecutable" maxlength="4096" placeholder="例如 git" autocomplete="off"></label><label>参数（JSON 字符串数组）<textarea name="precheckArgs" rows="2" placeholder='["status", "--porcelain"]'></textarea></label><label>工作目录（可选）<input name="precheckCwd" maxlength="4096" autocomplete="off"></label></details><button id="runtimeTimerSubmit" type="submit" disabled>创建定时器</button><p id="runtimeTimerStatus" role="status" aria-live="polite"></p></form></details>
      </section>

      <section class="agent-panel" aria-labelledby="runtimeOutboxTitle"><div class="runtime-column-heading"><div><p class="eyebrow">DELIVERY RECEIPTS</p><h3 id="runtimeOutboxTitle">通知与回执</h3></div></div><div id="runtimePushControls" aria-live="polite"></div><div id="runtimeOutbox" class="runtime-stack"><p class="runtime-empty">等待通知记录…</p></div></section>
      <details class="agent-panel agent-limits-panel"><summary>运行限制</summary><dl id="runtimeLimits" class="runtime-limits"></dl></details>
    </aside>
  </div>
</section>`;
