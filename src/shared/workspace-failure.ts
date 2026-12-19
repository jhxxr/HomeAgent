import { z } from 'zod';
import { AppError } from './protocol.js';

// Only a bounded category crosses the provider boundary. Free-form model
// reports, command output and provider messages never choose a recovery policy.
export const adapterFailureSchema = z.enum(['authentication', 'quota', 'network', 'turn_limit', 'model_unavailable', 'provider_error']);
export type AdapterFailure = z.infer<typeof adapterFailureSchema>;
export const workFailureSchema = z.enum([...adapterFailureSchema.options, 'permission', 'engine_unavailable',
  'runner_unavailable', 'timeout', 'interrupted', 'uncertain', 'stale', 'invalid_report', 'context_limit', 'workspace']);
export type WorkFailure = z.infer<typeof workFailureSchema>;
export type DiagnosisCode = WorkFailure | 'check_failed' | 'evidence_missing' | 'task_failed' | 'operator_rejected' | 'review_unresolved';

const advice: Record<DiagnosisCode, [string, string]> = {
  authentication: ['引擎登录失效', '在 Runner 的系统账号下重新登录原 CLI，确认可用。不要在这里填写密钥或验证码。'],
  quota: ['引擎额度不足或限流', '核对服务额度与限流窗口，恢复后再继续。项目执行额度与服务商额度分开计算。'],
  network: ['引擎连接异常', '在 Runner 上检查网络、代理和证书，确认原服务恢复。'],
  turn_limit: ['引擎轮次达到上限', '核对已完成的步骤，缩小剩余任务或拆分要求。'],
  model_unavailable: ['模型不可用', '核对原会话的模型名称和访问权限。需要更换模型时请提交新版本。'],
  provider_error: ['引擎服务异常', '检查原 CLI 的本地错误记录，确认服务状态后补充线索。'],
  permission: ['权限或审批受限', '核对设备项目、允许的路径和命令及审批结果。恢复不会扩大权限或复用已消费的批准。'],
  engine_unavailable: ['执行引擎不可用', '检查原引擎的安装、授权及 Runner 上报状态。恢复不会自动切换引擎。'],
  runner_unavailable: ['执行端不可用', '确认 Runner 已连接并支持本次工作所需能力，必要时同步升级。'],
  timeout: ['执行超时', '先检查工作目录和命令是否已完成，再说明剩余步骤或调整执行预算。'],
  interrupted: ['执行中断', '先核对工作目录、命令记录和已经发生的修改，再说明剩余步骤。'],
  uncertain: ['执行结果未确认', '检查保存的任务、工作目录和快照。确认哪些操作已生效，不要重复执行。'],
  stale: ['验证现场已变化', '核对输入、文件和已保存的检查记录，使用一致的源码重新验证。'],
  invalid_report: ['交接报告不符合要求', '核对模块标识、报告格式和证据引用，仅补齐缺失内容。'],
  context_limit: ['交接内容超出限制', '缩短材料或拆分任务，保留完整约束和验收要求。'],
  workspace: ['工作目录或快照异常', '检查隔离目录、Git 引用和保存的修改，先保留现有文件。'],
  check_failed: ['验收检查未通过', '在「验证」中核对退出码和输出，说明代码、依赖或测试环境的修复方案。'],
  evidence_missing: ['验收证据不完整', '核对指定文件、命令和参数，补充本次执行缺失的证据。'],
  task_failed: ['模块未完成', '根据失败记录提供新的证据或具体修复思路。'],
  operator_rejected: ['成果已退回', '请补充修改要求，或提供新的证据和修复思路。'],
  review_unresolved: ['修复未通过复验', '在「验证」核对未解决的问题，提供新证据或具体修复思路后再继续此修复模块。修改后的文件须重新复验。'],
};

export function workDiagnosis(code: DiagnosisCode, requiresInspection = false) {
  const [title, guidance] = advice[code];
  return { code, title, guidance, requiresInspection };
}
export type WorkDiagnosis = ReturnType<typeof workDiagnosis>;

/** Only classify trusted application errors, not arbitrary strings that
 * happen to mention a quota, credentials or permissions. */
export function workFailureFromError(error: unknown): WorkFailure | undefined {
  if (!(error instanceof AppError)) return;
  switch (error.code) {
    case 'run_timeout': case 'harness_timeout': return 'timeout';
    case 'device_disconnected': case 'cancelled': return 'interrupted';
    case 'verification_uncertain': case 'workspace_git_interrupted': return 'uncertain';
    case 'verification_checkpoint': case 'verification_stale': case 'artifact_changed': case 'workspace_git_changed': return 'stale';
    case 'work_engine_unavailable': case 'harness_unavailable': return 'engine_unavailable';
    case 'device_unavailable': case 'workspace_capability_unavailable': case 'planning_unavailable':
    case 'review_unavailable': case 'direct_delivery_unavailable': case 'turn_settings_unavailable': return 'runner_unavailable';
    case 'work_context_limit': return 'context_limit';
    case 'work_report_missing': case 'work_report_invalid': case 'work_report_binding': case 'work_report_references':
    case 'planning_binding': case 'result_references': case 'result_binding': case 'review_binding': return 'invalid_report';
    case 'permissions_changed': case 'workspace_write_scope': case 'verification_denied': case 'verification_forbidden':
    case 'planning_mutation': case 'observer_mutation': case 'approval_binding': return 'permission';
    default:
      if (error.status === 403) return 'permission';
      if (error.code.startsWith('workspace_git_') || ['work_output_binding', 'work_base_binding', 'direct_delivery_binding'].includes(error.code)) return 'workspace';
  }
}
