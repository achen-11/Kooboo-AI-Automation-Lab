import type { AutomationReport, AutomationTask, TaskStatus, OptimizationPolicy, OptimizationRun } from './automation.js';
import type { ItemDisposition } from './dispositions.js';
import { deriveHumanNotice, type DiagnosticCategory, type HumanNotice, type RecommendedAction } from './human-diagnostics.js';
import type { SiteDeliveryTarget } from './site-delivery.js';
export interface OptimizationSummary { state: OptimizationRun['state']; policy: Omit<OptimizationPolicy,'sop'>; round: number; activeTaskId: string; reportId: string | null; reason: string; nextStep: string }

export type TaskTab = 'overview' | 'report' | 'execution' | 'usage' | 'input' | 'delivery';
export type TaskRecoveryTarget = Pick<AutomationTask, 'id' | 'status' | 'stopped'> & { kind?: AutomationTask['kind']; canAdjustSiteNames?: boolean; canHandoffConversation?: boolean; canSwitchConversation?: boolean; canAnswerPendingInput?: boolean };
export type TaskRecoveryAction = 'resume' | 'force-resume' | 'confirm-stopped' | 'adjust-site-names' | 'handoff-conversation' | 'answer-pending-input';

export const CONVERSATION_PAYLOAD_TOO_LARGE_PATTERN =
  /RequestEntityTooLarge|413\s+Request\s+Entity\s+Too\s+Large|payload_too_large_error|Failed to buffer the request body:\s*length limit exceeded|生成助手会话过载|会话已超载|历史中的多张.*图片已使该会话无法接收/i;

export function isConversationPayloadTooLarge(...texts: Array<string | null | undefined>): boolean {
  return CONVERSATION_PAYLOAD_TOO_LARGE_PATTERN.test(texts.filter(Boolean).join('\n'));
}

export function canHandoffGenerationConversation(task: AutomationTask): boolean {
  const generation = task.generation;
  return task.kind === 'generation'
    && task.stopped === true
    && ['failed', 'interrupted'].includes(task.status)
    && Boolean(task.generatedSiteId)
    && Boolean(generation?.prepared)
    && Boolean(generation?.conversationId)
    && isConversationPayloadTooLarge(task.interruption?.reason, task.error, task.context);
}

export function canSwitchGenerationConversation(task: AutomationTask): boolean {
  const generation = task.generation;
  return task.kind === 'generation'
    && task.stopped === true
    && ['failed', 'interrupted'].includes(task.status)
    && Boolean(task.generatedSiteId)
    && Boolean(generation?.prepared)
    && Boolean(generation?.conversationId)
    && generation?.deliveryState !== 'sending'
    && !hasPendingAskUserInput(task)
    && ['failed', 'interrupted'].includes(generation?.state || '')
    && !canHandoffGenerationConversation(task);
}

export function hasPendingAskUserInput(task: Pick<AutomationTask, 'generation'>): boolean {
  const pending = task.generation?.pending as { callId?: unknown; name?: unknown } | null | undefined;
  return Boolean(
    pending
    && typeof pending === 'object'
    && pending.name === 'ask_user_input'
    && typeof pending.callId === 'string'
    && pending.callId.trim(),
  );
}

export function canAnswerPendingInput(task: AutomationTask): boolean {
  return task.kind === 'generation'
    && task.stopped === true
    && ['pending', 'failed', 'interrupted'].includes(task.status)
    && Boolean(task.generatedSiteId)
    && hasPendingAskUserInput(task);
}

export function canAdjustTaskSiteNames(task: AutomationTask): boolean {
  const generation = task.generation;
  return task.kind === 'generation' && task.stopped === true && ['pending', 'failed', 'interrupted'].includes(task.status)
    && !task.generatedSiteId && !task.threadId && !generation?.createAttempted && !generation?.legacySubmitted
    && !generation?.deliveryId && !generation?.deliveryState && !generation?.conversationId && !generation?.runId && !generation?.previousRunId
    && !generation?.prepared && !generation?.transferTaskId && !generation?.transferComplete && !generation?.repairBatch && !generation?.next && !task.delivery
    && /自定义站点名或子域名已被占用|站点名称或子域名连续 \d+ 次被占用/.test(task.interruption?.reason || task.error || '');
}
export function taskRecoveryAction(task?: TaskRecoveryTarget): TaskRecoveryAction | null {
  if (!task) return null;
  if (task.stopped === true && task.canAdjustSiteNames && ['pending', 'failed', 'interrupted'].includes(task.status)) return 'adjust-site-names';
  if (task.stopped === true && task.canHandoffConversation && ['failed', 'interrupted'].includes(task.status)) return 'handoff-conversation';
  if (task.stopped === true && task.canAnswerPendingInput && ['pending', 'failed', 'interrupted'].includes(task.status)) return 'answer-pending-input';
  if (task.stopped === true && ['pending', 'failed', 'interrupted', 'cancelled'].includes(task.status)) return 'resume';
  if (task.stopped === false && ['pending', 'interrupted'].includes(task.status)) return 'confirm-stopped';
  return null;
}
export type DeliveryTask = Pick<AutomationTask, 'id' | 'kind' | 'environmentId' | 'status' | 'delivery'> & { stopped?: boolean; generatedSiteId?: string | null; report: Pick<AutomationReport, 'quality'> | null };
export type TaskSummary = Pick<AutomationTask, 'id' | 'kind' | 'resourceId' | 'resourceName' | 'scenario' | 'scope' | 'environmentId' | 'generatedSiteId' | 'parentId' | 'evaluationTaskId' | 'stage' | 'status' | 'stopped' | 'createdAt' | 'updatedAt' | 'siteUrl' | 'usage'> & {
  report: (Pick<AutomationReport, 'quality' | 'scores'> & { overallScore?: number | null; recommendedAction?: RecommendedAction; issueCount: number; unverifiedCount: number }) | null;
  /** Compact list results remain accessible when a later task changes the site. */
  reportCurrent?: boolean;
  attention: string;
  attentionCategory?: DiagnosticCategory;
  humanAttention?: HumanNotice;
  nextStep: string;
  canAdjustSiteNames?: boolean;
  canHandoffConversation?: boolean;
  canSwitchConversation?: boolean;
  canAnswerPendingInput?: boolean;
  autoEvaluate?: boolean;
  autoDelivery?: boolean;
  deliveryStatus?: string;
  optimization?: OptimizationSummary;
  optimizationRootId?: string;
  optimizationRound?: number;
  completionFirst?: boolean;
  hardMaxRounds?: number;
  delivery?: Pick<NonNullable<AutomationTask['delivery']>, 'status'> & { targetUrl?: string };
  disposition?: ItemDisposition;
};
export interface WorkflowActiveSummary { tasks: number; learning: number; reason: string }
export interface TaskSnapshot { task: TaskSummary; evaluation: TaskSummary | null; active?: TaskSummary | null; currentReportId?: string | null; deliveryEnabled: boolean; delivery?: SiteDeliveryTarget | null; canDeliver?: boolean; deliverTaskId?: string; canForceDeliver?: boolean; forceDeliverTaskId?: string; canCompareLive?: boolean; disposition?: ItemDisposition; resourceDisposition?: ItemDisposition; workflowActive?: WorkflowActiveSummary; latest: { seq: number; time: number; message: string; taskId: string } | null }
export interface CompactNotice { id: string; taskId: string; resourceName: string; title: string; summary: string; tab: TaskTab; createdAt: number; readAt: number | null; currentStatus?: TaskStatus; superseded: boolean }
export interface NoticePage<T = CompactNotice> { items: T[]; total: number; unread: number; page: number; pages: number; pageSize: number }

export const stageNames: Record<string, string> = { prepare: '资料准备', generation: '站点生成', handoff: '交接评测', evaluation: '独立评测', delivery: '交付核验', optimization: '质量优化' };
/** Unconfirmed historical executions reserve capacity but are not running jobs. */
export function taskExecuting(task: Pick<AutomationTask, 'status' | 'stopped'>): boolean {
  return !task.stopped && (task.status === 'running' || task.status === 'cancelling');
}
export function brief(text: string, max = 160): string {
  const value = text.replace(/\s+/g, ' ').trim();
  return value.length > max ? value.slice(0, max) + '…' : value;
}
export function taskSummary(task: AutomationTask): TaskSummary {
  const { id, kind, resourceId, resourceName, scenario, scope, environmentId, generatedSiteId, parentId, evaluationTaskId, stage, status, stopped, createdAt, updatedAt, siteUrl, usage } = task;
  const needsAttention = ['pending', 'failed', 'interrupted'].includes(status);
  const adjustNames = canAdjustTaskSiteNames(task);
  const handoffConversation = canHandoffGenerationConversation(task);
  const switchConversation = canSwitchGenerationConversation(task);
  const answerPendingInput = canAnswerPendingInput(task);
  const humanAttention = needsAttention
    ? deriveHumanNotice({
        reason: task.interruption?.reason,
        error: task.error,
        stage: task.interruption?.stage || stage,
        scenario,
        generatedSiteId,
        evidence: task.interruption?.evidence,
        nextSteps: task.interruption?.nextSteps,
        userSummary: task.interruption?.userSummary,
        lastAction: task.followup?.lastAction,
      })
    : undefined;
  return { id, kind, resourceId, resourceName, scenario, scope, environmentId, generatedSiteId, parentId, evaluationTaskId, stage, status, stopped, createdAt, updatedAt, siteUrl, usage,
    optimization: task.optimization ? {state:task.optimization.state,policy:{targetScore:task.optimization.policy.targetScore,maxRounds:task.optimization.policy.maxRounds,maxCostCny:task.optimization.policy.maxCostCny},round:task.optimization.rounds.at(-1)!.number,activeTaskId:task.optimization.activeTaskId,reportId:task.optimization.reportId,reason:brief(task.optimization.reason),nextStep:brief(task.optimization.nextSteps[0]||'')} : undefined,
    optimizationRootId: task.optimizationRootId, optimizationRound: task.optimizationRound,completionFirst:!!task.autonomy,hardMaxRounds:task.autonomy?.policy.hardMaxRounds,
    report: task.report ? { quality: task.report.quality, scores: task.report.scores, ...(task.report.overallScore !== undefined ? { overallScore: task.report.overallScore } : {}), ...(task.report.humanSummary?.recommendedAction ? { recommendedAction: task.report.humanSummary.recommendedAction } : {}), issueCount: task.report.issues.length, unverifiedCount: task.report.coverage.unverified.length } : null,
    attention: humanAttention ? brief(humanAttention.headline) : '',
    ...(humanAttention ? { attentionCategory: humanAttention.category, humanAttention } : {}),
    nextStep: adjustNames ? '自动调整被占用的站点名称或子域名后继续原任务。' : handoffConversation ? '保留当前站点和资料，自动切换干净新会话继续完成任务。' : answerPendingInput ? '打开回答窗口直接确认或补充输入，回复 Kooboo 挂起请求后继续执行。' : brief(humanAttention?.userActions[0] || task.interruption?.nextSteps[0] || ''),
    canAdjustSiteNames: adjustNames,
    canHandoffConversation: handoffConversation,
    canSwitchConversation: switchConversation,
    canAnswerPendingInput: answerPendingInput,
    ...(task.autoEvaluate !== undefined ? { autoEvaluate: task.autoEvaluate } : {}),
    ...(task.autoDelivery !== undefined ? { autoDelivery: task.autoDelivery } : {}),
    deliveryStatus: task.delivery?.status,
    delivery: task.delivery ? { status: task.delivery.status, ...(task.delivery.target?.siteUrl ? { targetUrl: task.delivery.target.siteUrl } : {}) } : undefined };
}
export function initialTaskTab(search: string): TaskTab {
  const value = new URLSearchParams(search).get('tab');
  return ['overview', 'report', 'execution', 'usage', 'input', 'delivery'].includes(value || '') ? value as TaskTab : 'overview';
}
export function compactNotice(notice: { id: string; taskId: string; title: string; createdAt: number; readAt: number | null }, task?: Pick<TaskSummary, 'resourceName' | 'status' | 'delivery'>): CompactNotice {
  const delivery = notice.title.includes('交付');
  const interruption = /中断|核查|检查|未启动/.test(notice.title);
  const summaries: Record<string, string> = { '任务已中断': '自动跟进未能继续，请查看中断原因与下一步。', '评测报告已完成': '评分、问题清单和证据已保存。', '生成已结束': '生成阶段已结束，可查看站点或按需发起评测 / 交付。', '自动交付未启动': '源站评测已结束，请查看交付条件。', '跨环境交付完成': '目标站迁移完成，HTTP 可达性检查通过。', '交付核验完成': '目标站核验结果与证据已保存。', '交付需要核查': '请核查迁移回执或目标站状态。', '交付已中断': '请查看交付原因与恢复方式。', '交付恢复检查': '服务恢复后需要检查交付状态。' };
  const superseded = Boolean(task && interruption && (delivery ? task.delivery?.status === 'completed' : !['pending', 'failed', 'interrupted'].includes(task.status)));
  const {id,taskId,title,createdAt,readAt}=notice;
  return { id, taskId, title, createdAt, readAt, resourceName: task?.resourceName || '任务', summary: summaries[notice.title] || '查看任务详情了解进展。', tab: delivery ? 'delivery' : notice.title.includes('报告') ? 'report' : 'overview', currentStatus: task?.status, superseded };
}
