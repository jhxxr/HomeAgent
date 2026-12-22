const priorityOptions = '<option value="high">优先</option><option value="normal" selected>标准</option><option value="background">后台</option>';

export const workspaceView = `<link rel="stylesheet" href="/assets/workspace.css">
<section id="console-view-workspaces" class="workspace-page" data-console-panel="workspaces" aria-label="我的工作" hidden>
  <p id="wsAvailability" class="ws-availability" role="status" hidden></p>
  <div id="wsErrorBox" class="ws-error-box" hidden><p id="wsError" role="alert"></p><button id="wsRetry" class="ws-button ws-secondary" type="button">重新读取</button></div>
  <div id="wsScopeEmpty" class="ws-callout" hidden><strong>连接一个工作的项目</strong><p>选择已授权的设备与项目，让目标、方案与成果留在同一处。</p><button id="wsManageScopes" class="ws-button ws-secondary" type="button">连接设备与项目</button></div>

  <section id="wsOverview" class="ws-overview" aria-labelledby="wsOverviewTitle">
    <header class="ws-overview-heading"><div><p class="ws-page-label">我的工作</p><h2 id="wsOverviewTitle" tabindex="-1">正在读取你的工作。</h2></div><button id="wsNew" class="ws-button ws-primary" type="button">＋ 开始工作</button></header>
    <div class="ws-list-toolbar"><div id="wsFilters" class="ws-filters" role="group" aria-label="筛选工作"></div><details id="wsFilterMenu" class="ws-filter-menu"><summary id="wsFilterMenuSummary">查找与筛选</summary><div class="ws-filter-content"><label for="wsSearch">查找目标<input id="wsSearch" type="search" placeholder="输入目标关键词" autocomplete="off"></label><label for="wsScope">设备与项目<select id="wsScope" aria-describedby="wsScopeHint"><option value="">所有已授权项目</option></select></label><p id="wsScopeHint" class="ws-muted"></p><div class="ws-filter-foot"><span id="wsSync" class="ws-muted" role="status">等待同步</span><div class="ws-filter-actions"><button id="wsClearFilter" class="ws-button ws-quiet" type="button" hidden>清除筛选</button><button id="wsRefresh" class="ws-button ws-quiet" type="button">重新读取</button></div></div></div></details></div>
    <p id="wsListStatus" class="ws-sr-only" role="status"></p>
    <div id="wsWorkList" class="ws-work-list"><p class="ws-empty">正在读取工作记录…</p></div>
    <button id="wsConnectCloud" class="ws-button ws-quiet ws-connect-cloud" type="button" hidden>连接已有的云助手 ↗</button>
  </section>

  <section id="wsInitiation" class="ws-initiation" aria-labelledby="wsStartTitle" hidden>
    <button id="wsCancelStart" class="ws-button ws-back" type="button">← 我的工作</button>
    <header class="ws-start-heading"><div class="ws-step-bar"><p id="wsStartStep" class="ws-page-label">开始工作 · 1 / 2</p><div id="wsStartProgress" class="ws-step-progress" aria-hidden="true"><span class="is-active"></span><span></span></div></div><h2 id="wsStartTitle" tabindex="-1">这次，要完成什么？</h2><p id="wsStartDescription" class="ws-intro">写下目标，也可以粘贴已经讨论好的完整方案。</p></header>
    <form id="wsStartForm" class="ws-start-form">
      <div id="wsStartGoalStep" class="ws-step-fields">
        <label for="wsGoal">交付目标<textarea id="wsGoal" name="goal" rows="5" required maxlength="8000" placeholder="描述最终想得到的结果。已有的方案与决定可以一起写在这里。"></textarea></label>
        <label for="wsStartScope">目标项目<select id="wsStartScope" aria-describedby="wsStartContext"><option value="">选择已授权项目</option></select></label>
      </div>
      <div id="wsStartConfirmStep" class="ws-step-fields" hidden>
        <p id="wsGoalReview" class="ws-goal-review"></p>
        <label for="wsPlan">核对执行方案<span class="ws-field-hint">沿用你填写的目标或方案，可在此调整。</span><textarea id="wsPlan" name="plan" rows="4" required maxlength="16000"></textarea></label>
        <label for="wsAcceptance">怎样才算完成？<span class="ws-field-hint" id="wsAcceptanceHint">一行一项。未指定检查方式的条件，交付时由你核对成果与执行证据。</span><textarea id="wsAcceptance" name="acceptanceCriteria" rows="3" maxlength="8000" placeholder="填写你认可的完成条件"></textarea></label>
        <details class="ws-check-settings" hidden><summary>为完成条件指定自动验收方式</summary><div id="wsStartChecks"></div></details>
        <details id="wsDeliveryOptions" class="ws-start-options">
          <summary id="wsDeliverySummary">分工、复核与交付方式 · 标准单路执行</summary>
          <div class="ws-start-options-body">
            <label class="ws-automation-option ws-planning-option" for="wsAutoPlan"><input id="wsAutoPlan" type="checkbox"><span>自动安排分工<small id="wsPlanningHint">先用一次只读执行检查项目，再按依赖和文件范围安排工作。简单任务可不勾选。</small></span></label>
            <label class="ws-automation-option ws-planning-option" for="wsUseLessons"><input id="wsUseLessons" type="checkbox"><span>参考本项目已保存的经验<small>仅首版。按指定文件或完全相同的命令及参数匹配，每个相关模块最多 3 条，可能发给所选引擎。仍须重新验收。</small></span></label>
            <label class="ws-automation-option" for="wsDirectDelivery" hidden><input id="wsDirectDelivery" type="checkbox"><span>单文件直接交付<small>仅首版：只改并交回验收指定的一个文件，同一次执行完成全部检查，不另开交付会话。不能同时指定复核、自动分工或自动选引擎。</small></span></label>
            <label for="wsStartReviewer" hidden>独立复核（可选）<span class="ws-field-hint">指定引擎后，另开只读会话检查实现。有阻断问题才安排修复，复核和修复共用本项工作额度。</span><select id="wsStartReviewer"><option value="">按需复核</option></select></label>
            <label for="wsRecheckFixes" class="ws-automation-option ws-planning-option" hidden><input id="wsRecheckFixes" type="checkbox"><span>修复后复验<small>仅出现阻断问题时，原复核引擎会新开只读会话，在修复后的文件上逐项提供证据。复验未通过则暂停，等待你的新线索。首次通过不增加执行次数。</small></span></label>
          </div>
        </details>
        <details id="wsBudgetOptions" class="ws-budget-options">
          <summary id="wsBudgetPreview">协作与执行额度</summary>
          <p id="wsBudgetSteps" class="ws-muted"></p>
          <label for="wsStartPriority">项目排队优先级<select id="wsStartPriority">${priorityOptions}</select>
            <span class="ws-field-hint">同一项目按批次轮转。优先工作可提前，后台工作等待后也会轮到，不打断正在执行的模块。</span>
          </label>
          <label class="ws-automation-option" for="wsEconomy"><input id="wsEconomy" type="checkbox"><span>精简协作<small>自动分工时合并同一范围内可合并的连续步骤，限制额外复核，额度紧张时减少并行。保留指定复核和最终验收。自动选引擎时倾向用量较低的可比引擎。</small></span></label>
          <label for="wsMaxRuns">整项工作执行上限<input id="wsMaxRuns" type="number" min="1" max="100" step="1" inputmode="numeric" placeholder="12" aria-describedby="wsBudgetNote wsBudgetWarning"></label>
          <p id="wsBudgetNote" class="ws-muted">默认 12 次，所有版本共用。拆分、修复和审批后续跑也会占用次数。一次执行可能多次调用模型，这不是费用或 Token 上限。</p>
          <p id="wsBudgetWarning" class="ws-form-status" role="status"></p>
        </details>
        <details class="ws-start-constraints"><summary>补充约束与设置</summary><label for="wsConstraints">需要遵守的约束<span class="ws-field-hint">一行一项；材料与已作决定也可写入执行方案。</span><textarea id="wsConstraints" name="constraints" rows="3" maxlength="8000"></textarea></label><fieldset class="ws-execution-fields"><legend>执行偏好</legend><div class="ws-execution-grid"><label for="wsStartHarness">引擎<select id="wsStartHarness" aria-describedby="wsStartExecutionNote"><option value="">项目默认</option></select></label><label for="wsStartModel">模型<select id="wsStartModel" aria-describedby="wsStartExecutionNote"><option value="">CLI 默认</option></select></label><label for="wsStartThinking">思考等级<select id="wsStartThinking" aria-describedby="wsStartExecutionNote"><option value="">默认</option></select></label></div><p id="wsStartExecutionNote" class="ws-muted" role="status" aria-live="polite"></p></fieldset><label class="ws-automation-option" for="wsAllowFileWrites"><input id="wsAllowFileWrites" type="checkbox"><span>允许在隔离工作目录内修改文件<small>仅限本项工作，仍遵守项目访问权限。</small></span></label><label class="ws-automation-option" for="wsAllowDeclaredChecks"><input id="wsAllowDeclaredChecks" type="checkbox"><span>自动运行已配置的验证命令<small>仅限保存方案中的准确验证命令；其他操作仍需单独批准。</small></span></label></details>
        <p id="wsAutomationSummary" class="ws-muted" hidden></p>
      </div>
      <p id="wsStartContext" class="ws-muted"></p>
      <div class="ws-form-footer"><button id="wsStartPrevious" class="ws-button ws-quiet" type="button" hidden>← 调整目标</button><button id="wsStartSubmit" class="ws-button ws-primary" type="submit">下一步 · 核对方案</button></div>
      <p id="wsStartStatus" class="ws-form-status" role="status" aria-live="polite"></p>
    </form>
  </section>

  <section id="wsDetail" class="ws-detail" aria-labelledby="wsTitle" hidden>
    <div class="ws-detail-path"><button id="wsBack" class="ws-button ws-back" type="button">← 我的工作</button><div class="ws-detail-tools"><button id="wsOpenContext" class="ws-button ws-quiet" type="button" aria-haspopup="dialog" aria-controls="wsContextDrawer">方案与证据</button><details id="wsMoreMenu" class="ws-more-menu"><summary aria-label="更多工作与成果操作">更多 ···</summary><div class="ws-more-content"><p id="wsIdentity" class="ws-muted"></p><div id="wsArtifactActions"></div><button id="wsShowVersions" class="ws-button ws-quiet" type="button">查看要求版本</button><button id="wsDetailRefresh" class="ws-button ws-quiet" type="button">重新读取工作</button></div></details></div></div>
    <header class="ws-detail-heading"><div class="ws-detail-title-group"><h2 id="wsTitle" tabindex="-1">读取工作…</h2><p id="wsDetailMeta" class="ws-detail-meta"></p></div><span id="wsState" class="ws-state">等待记录</span></header>
    <div id="wsAttention" class="ws-attention" hidden><p id="wsAttentionText" role="status"></p><button id="wsFocusAction" class="ws-button ws-primary" type="button">处理当前决定 ↓</button></div>
    <p id="wsRevisionNotice" class="ws-revision-notice" role="status" hidden></p>
    <div id="wsDetailContent">
      <section id="wsArtifactPanel" class="ws-artifact-panel" aria-labelledby="wsArtifactHeading" hidden>
        <div class="ws-artifact-heading"><h3 id="wsArtifactHeading">成果</h3><div class="ws-artifact-tools"><label for="wsArtifactSelect" class="ws-artifact-picker"><span class="ws-sr-only">选择成果版本（区别于要求版本）</span><select id="wsArtifactSelect"></select></label><a id="wsArtifactQuickOpen" class="ws-button ws-quiet ws-artifact-open-link" target="_blank" rel="noopener noreferrer" hidden>新窗口打开 ↗</a></div></div>
        <div id="wsArtifactContent" class="ws-artifact-content" aria-label="成果内容"></div>
      </section>
      <section id="wsBeforeArtifact" class="ws-before-artifact" aria-labelledby="wsBeforeTitle" hidden><div class="ws-stage-mark" aria-hidden="true">↗</div><h3 id="wsBeforeTitle">目标已保存</h3><p id="wsBeforeDescription" class="ws-intro"></p><button id="wsViewPlan" class="ws-button ws-quiet" type="button" aria-haspopup="dialog">查看方案 ↗</button></section>
      <div class="ws-stage-foot"><button id="wsArtifactVerification" class="ws-verification" type="button" aria-haspopup="dialog" aria-controls="wsContextDrawer"></button><button id="wsStageStatus" class="ws-verification" type="button" aria-haspopup="dialog" aria-controls="wsContextDrawer">协作进度 ↗</button></div>
      <section id="wsActionZone" class="ws-action-zone" aria-label="当前下一步">
        <div id="wsDecisionNavigation" class="ws-decision-navigation" hidden><p id="wsDecisionCount" role="status" aria-live="polite"></p><div><button id="wsPreviousDecision" class="ws-button ws-quiet" type="button" aria-label="上一项待确认事项">←</button><button id="wsNextDecision" class="ws-button ws-quiet" type="button" aria-label="下一项待确认事项">→</button></div></div>
        <div id="wsArtifactDecisions" class="ws-decisions"></div><div id="wsGeneralDecisions" class="ws-decisions"></div><div id="wsApprovals" class="ws-decisions"></div>
        <div id="wsDefaultAction" class="ws-default-action"><p id="wsNextStep" class="ws-muted"></p><button id="wsReviseArtifact" class="ws-button ws-primary" type="button">修改这份成果</button><button id="wsReviseGoal" class="ws-button ws-secondary" type="button" hidden>补充要求</button></div>
        <section id="wsRecovery" aria-labelledby="wsRecoveryTitle" hidden><h3 id="wsRecoveryTitle">核对暂停原因，再继续</h3><div id="wsRecoveryReason" class="ws-muted"></div><form id="wsRecoveryForm">
          <fieldset id="wsRecoveryScope" hidden><legend>这条线索适用于哪些暂停模块？</legend><div id="wsRecoveryModules"></div></fieldset>
          <label id="wsRecoveryInspection" class="ws-automation-option" for="wsRecoveryInspected" hidden><input id="wsRecoveryInspected" type="checkbox"><span>我已检查工作目录和命令记录，核实哪些操作已生效<small id="wsRecoveryTarget"></small><small>结果未确认时不会自动重试。请在下方说明剩余步骤；此确认不代替操作审批。</small></span></label>
          <label for="wsRecoveryEvidence">新的证据或具体修复思路<textarea id="wsRecoveryEvidence" rows="3" required maxlength="8000" placeholder="说明条件发生了什么变化，或下一次可尝试的具体修复。"></textarea></label><button id="wsRecoverySubmit" class="ws-button ws-primary" type="submit">保存线索并继续</button><p id="wsRecoveryStatus" class="ws-form-status" role="status" aria-live="polite"></p></form></section>
        <section id="wsRevisionPanel" class="ws-revision-panel" aria-labelledby="wsRevisionTitle" hidden>
          <div class="ws-section-heading"><h3 id="wsRevisionTitle">这次想怎样修改？</h3><button id="wsCloseRevision" class="ws-button ws-quiet" type="button">收起</button></div>
          <form id="wsRevisionForm"><p id="wsRevisionTarget" class="ws-muted"></p><label for="wsRevisionText"><span class="ws-sr-only">本次修改要求</span><textarea id="wsRevisionText" name="text" rows="3" required maxlength="8000" placeholder="描述想要的变化。所有修改都留在这项工作里。"></textarea></label><div id="wsRevisionSelection" class="ws-revision-selection"><button id="wsSelectLocation" class="ws-button ws-quiet" type="button" aria-pressed="false">在成果上选取位置</button><p id="wsSelectionHelp" class="ws-muted" role="status" aria-live="polite"></p></div><details id="wsLocationDisclosure"><summary id="wsLocationSummary">修改位置（可选）</summary><label for="wsRevisionLocation">位置与补充描述<input id="wsRevisionLocation" name="location" maxlength="2000" autocomplete="off" placeholder="例如：安装指南 / Windows 步骤"></label></details><details><summary>更多约束</summary><label for="wsRevisionAcceptance">补充完成条件<span class="ws-field-hint">一行一项，已有条件保留。未指定检查方式的新增条件由你验收。</span><textarea id="wsRevisionAcceptance" name="acceptanceCriteria" rows="2" maxlength="8000"></textarea></label>
            <details class="ws-check-settings" hidden><summary>为新增条件指定自动验收方式</summary><div id="wsRevisionChecks"></div></details>
          </details>
          <details id="wsRevisionScope" hidden><summary id="wsRevisionScopeTitle">指定修改模块（可选）</summary>
            <p class="ws-field-hint">仅在明确修改范围时勾选。将跳过重新规划，同时重做下游、共用文件的模块及指定复核，并重新验收全部条件。</p>
            <div id="wsRevisionModules"></div><button type="button" id="wsClearModules" class="ws-button ws-quiet">清除选择</button>
          </details>
          <div class="ws-form-footer"><p class="ws-muted">原成果继续保留。</p><button id="wsRevisionSubmit" class="ws-button ws-primary" type="submit">提交这次修改</button></div><p id="wsRevisionStatus" class="ws-form-status" role="status" aria-live="polite"></p></form>
        </section>
      </section>
    </div>
    <p id="wsDetailStatus" class="ws-form-status" role="status" aria-live="polite"></p>
  </section>

  <dialog id="wsContextDrawer" class="ws-context-drawer" aria-labelledby="wsContextTitle">
    <header class="ws-drawer-heading"><h2 id="wsContextTitle" tabindex="-1">工作详情</h2><button id="wsCloseContext" class="ws-button ws-quiet" type="button" aria-label="关闭工作详情">关闭 ×</button></header>
    <div id="wsContextTabs" class="ws-context-tabs" role="tablist" aria-label="工作材料">
      <button id="wsTabPlan" type="button" role="tab" aria-selected="true" aria-controls="wsContextPlan" data-ws-tab="plan">方案</button>
      <button id="wsTabEvidence" type="button" role="tab" aria-selected="false" aria-controls="wsContextEvidence" data-ws-tab="evidence" tabindex="-1">验证</button>
      <button id="wsTabCollaboration" type="button" role="tab" aria-selected="false" aria-controls="wsContextCollaboration" data-ws-tab="collaboration" tabindex="-1">协作</button>
      <button id="wsTabActivity" type="button" role="tab" aria-selected="false" aria-controls="wsContextActivity" data-ws-tab="activity" tabindex="-1">记录</button>
    </div>
    <section id="wsContextPlan" class="ws-context-panel" role="tabpanel" aria-labelledby="wsTabPlan" tabindex="0"><h3>交付目标</h3><p id="wsGoalDescription" class="ws-intro"></p><p id="wsSource" class="ws-muted"></p><div id="wsSavedPlan" class="ws-plan"></div><div id="wsSavedConstraints"></div><details id="wsExecutionSettings" class="ws-execution-settings"><summary>执行偏好</summary><p id="wsExecutionSummary" class="ws-muted"></p><form id="wsPreferencesForm"><fieldset class="ws-execution-fields"><legend class="ws-sr-only">调整本项工作的执行偏好</legend><div class="ws-execution-grid"><label for="wsPreferencesHarness">引擎<select id="wsPreferencesHarness" aria-describedby="wsPreferencesExecutionNote"><option value="">项目默认</option></select></label><label for="wsPreferencesModel">模型<select id="wsPreferencesModel" aria-describedby="wsPreferencesExecutionNote"><option value="">CLI 默认</option></select></label><label for="wsPreferencesThinking">思考等级<select id="wsPreferencesThinking" aria-describedby="wsPreferencesExecutionNote"><option value="">默认</option></select></label></div><p id="wsPreferencesExecutionNote" class="ws-muted" role="status" aria-live="polite"></p></fieldset><p id="wsPreferencesRevision" class="ws-muted"></p><div class="ws-form-footer"><button id="wsPreferencesReset" class="ws-button ws-quiet" type="button">使用项目默认</button><button id="wsPreferencesSubmit" class="ws-button ws-secondary" type="submit">保存执行偏好</button></div><p id="wsPreferencesStatus" class="ws-form-status" role="status" aria-live="polite"></p></form></details><div id="wsRetainedDecisionDrafts"></div><details id="wsRevisionHistorySection"><summary>要求版本</summary><div id="wsVersions" class="ws-versions"></div></details></section>
    <section id="wsContextEvidence" class="ws-context-panel" role="tabpanel" aria-labelledby="wsTabEvidence" tabindex="0" hidden>
      <details id="wsReviewQuality" class="ws-budget-options" hidden>
        <summary id="wsReviewScore">阻断问题与复验</summary>
        <p id="wsReviewNote" class="ws-muted"></p>
        <div id="wsReviewFindings"></div>
      </details>
      <div class="ws-section-heading"><h3>当前要求的完成条件</h3><span id="wsAcceptanceCount" class="ws-muted"></span></div>
      <p id="wsEvidenceNote" class="ws-muted"></p><div id="wsAcceptanceList" class="ws-acceptance-list"></div>
      <details id="wsProjectLessons" hidden>
        <summary id="wsLessonsTitle">项目经验</summary>
        <p id="wsLessonsHint" class="ws-muted"></p>
        <form id="wsLessonForm" hidden>
          <label for="wsLessonCheck">关联已通过的验收项<select id="wsLessonCheck" required></select></label>
          <label for="wsLessonKind">经验类型<select id="wsLessonKind"><option value="project">项目约定</option><option value="repair">修复经验</option><option value="environment">环境信息</option></select></label>
          <label for="wsLessonNote">我核对过的经验<textarea id="wsLessonNote" rows="3" maxlength="500" required placeholder="只写可复用的结论，不要填写凭据、原始日志或私密路径。"></textarea></label>
          <p class="ws-muted">只保存你填写的内容，最多 500 字、1200 个 UTF-8 字节。90 天后或来源修订后失效。</p>
          <button id="wsLessonSave" class="ws-button ws-secondary" type="submit">保存为项目经验</button>
        </form>
        <p id="wsLessonStatus" role="status" class="ws-form-status" aria-live="polite"></p>
        <div id="wsLessonList"></div>
      </details>
      <details id="wsArtifactMetadata"><summary>所选成果的文件记录</summary><div id="wsArtifactMeta" class="ws-muted"></div></details>
    </section>
    <section id="wsContextCollaboration" class="ws-context-panel" role="tabpanel" aria-labelledby="wsTabCollaboration" tabindex="0" hidden>
      <div class="ws-section-heading"><h3>协作进度</h3><button id="wsCollaborationRefresh" type="button" class="ws-button ws-quiet">刷新进度</button></div>
      <p id="wsCollaborationStatus" class="ws-muted" role="status"></p>
      <details id="wsQueue" class="ws-budget-options" hidden>
        <summary id="wsQueueSummary">项目队列</summary>
        <p id="wsQueueCapacity" class="ws-muted"></p>
        <form id="wsPriorityForm">
          <label for="wsPriority">排队优先级<select id="wsPriority">${priorityOptions}</select></label>
          <button id="wsPrioritySave" class="ws-button ws-secondary" type="submit">保存优先级</button>
        </form>
        <p class="ws-muted">只调整后续批次，不中断当前执行，不重做已完成步骤。顺位不包含普通会话和审批。</p>
        <p id="wsPriorityStatus" class="ws-form-status" role="status" aria-live="polite"></p>
      </details>
      <div id="wsRunBudget" class="ws-run-budget" hidden></div>
      <details id="wsIncreaseBudget" class="ws-budget-options" hidden>
        <summary>增加执行总额度</summary>
        <form id="wsIncreaseForm">
          <label for="wsIncreaseLimit">新的总上限（不是追加次数）<input id="wsIncreaseLimit" type="number" min="2" max="100" step="1" inputmode="numeric" required aria-describedby="wsIncreaseNote"></label>
          <p id="wsIncreaseNote" class="ws-muted"></p>
          <button id="wsIncreaseSubmit" class="ws-button ws-secondary" type="submit">确认增加额度</button>
        </form>
      </details>
      <p id="wsIncreaseStatus" class="ws-form-status" role="status" aria-live="polite"></p>
      <div id="wsEngineUsage"></div>
      <h4>执行时间线</h4>
      <p id="wsTimelineNote" class="ws-muted"></p>
      <div id="wsTimeline"></div>
    </section>
    <section id="wsContextActivity" class="ws-context-panel" role="tabpanel" aria-labelledby="wsTabActivity" tabindex="0" hidden><h3>工作记录 <span id="wsHistoryCount" class="ws-muted"></span></h3><div id="wsActivity"></div></section>
  </dialog>
</section>`;
