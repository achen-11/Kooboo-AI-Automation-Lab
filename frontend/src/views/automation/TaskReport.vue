<script setup lang="ts">
import { computed, ref } from 'vue';
import { LoaderCircle, FileText, ExternalLink, ChevronDown, ChevronRight, Columns2, Image, Download, ShieldCheck } from '@lucide/vue';
import { taskStatusNames, type AutomationReport, type AutomationRule, type OptimizationProgress, type Scenario } from '../../../../shared/automation';
import {
  deriveEvaluationHumanSummary,
  evaluationVerdictLabels,
  recommendedActionLabels,
} from '../../../../shared/human-diagnostics';
import Disclosure from '../../components/Disclosure.vue';
import TablePagination from '../../components/TablePagination.vue';
import CompletenessReport from '../../components/CompletenessReport.vue';
import EvidenceViewer from '../../components/EvidenceViewer.vue';
import LiveSiteComparisonDialog from '../../components/LiveSiteComparisonDialog.vue';
import PromoteCheckRuleDialog from './PromoteCheckRuleDialog.vue';
import { evidenceLabel, type EvidenceContext } from '../../lib/evidence-preview';
import { useTaskSection } from './use-task-section';
import { formatDate } from '../../api';
import { scopeName } from './common';

const props = defineProps<{ taskId: string; revision: string; siteId?: string }>();
const selectedRound = ref<number | null>(null);
const { data, loading, error, load } = useTaskSection<{
  taskId: string | null;
  report: AutomationReport | null;
  rule: AutomationRule | null;
  evaluation?: { scope: 'homepage' | 'site'; scenario?: Scenario; siteUrl?: string; createdAt: number };
  historical?: boolean;
  selectedRound?: { brief?: string; progress?: OptimizationProgress };
  optimization?: { rounds: { number: number; evaluationTaskId?: string; generationTaskId: string; status: keyof typeof taskStatusNames; scores: AutomationReport['scores'] | null; summary: string }[] };
}>(
  () => props.siteId
    ? `/automation/site-deliveries/${props.siteId}/reports/${encodeURIComponent(props.taskId)}`
    : `/automation/tasks/${props.taskId}/sections/report${selectedRound.value === null ? '' : '?round=' + selectedRound.value}`,
  () => props.revision,
);
const names: Record<string, string> = { desktop: 'PC', mobile: '移动端', business: '业务' };
const qualities = { passed: '达到标准', failed: '需要改进', unverified: '有待验证' };
const severity = { critical: '严重', major: '主要', minor: '次要' };
const issueOpen = ref<number | null>(null), allEvidence = ref(false), page = ref(1);
const viewer = ref<InstanceType<typeof EvidenceViewer>>();
const liveComparison = ref<InstanceType<typeof LiveSiteComparisonDialog>>();
const promoteDialog = ref<InstanceType<typeof PromoteCheckRuleDialog>>();
const images = computed(() => data.value?.report?.artifacts.filter(file => file.type === 'image/png') || []);
const issueContexts = computed<EvidenceContext[]>(() => data.value?.report?.issues || []);
const assessmentContexts = computed<EvidenceContext[]>(() => data.value?.report?.assessments.map(item => ({
  title: (data.value?.rule?.criteria.find(criterion => criterion.id === item.criterionId)?.label || item.criterionId) + ' · ' + names[item.viewport],
  detail: item.reason,
  evidence: item.evidence,
})) || []);
const recheckContexts = computed<EvidenceContext[]>(() => data.value?.report?.rechecks?.map(item => ({
  title: data.value?.report?.review?.targets.find(target => target.id === item.id)?.title || item.id,
  detail: item.reason,
  evidence: item.evidence,
})) || []);
const recheckStatus = { resolved: '已解决', remaining: '仍存在', unverified: '未验证' };
const inheritedPathCount = computed(() => data.value?.report?.review?.inheritedPagePaths?.reduce((total, item) => total + item.paths.length, 0) || 0);
const pages = computed(() => Math.max(1, Math.ceil(images.value.length / 12)));
const visibleImages = computed(() => images.value.slice((page.value - 1) * 12, page.value * 12));
function artifact(name: string) { return `/api/v1/automation/reports/${data.value?.taskId}/artifacts/${encodeURIComponent(name)}`; }
function isImage(name: string) { return images.value.some(file => file.name === name); }
function label(name: string, index: number) { const file = images.value.find(file => file.name === name); return file ? evidenceLabel(file, index) : '证据文件 ' + (index + 1); }
function openGallery(name: string) {
  void viewer.value?.open([{ title: '全部截图', detail: '', evidence: images.value.map(file => file.name) }], 0, name, false);
}
function openPromoteRule(prefillIssue?: AutomationReport['issues'][number]) {
  if (!data.value?.taskId || !data.value?.report) return;
  void promoteDialog.value?.open({
    reportTaskId: data.value.taskId,
    rootTaskId: props.taskId,
    scenario: data.value.evaluation?.scenario,
    scope: data.value.evaluation?.scope,
    siteUrl: data.value.evaluation?.siteUrl,
    artifacts: data.value.report.artifacts,
    ...(prefillIssue ? { prefillIssue } : {}),
  });
}
const humanSummary = computed(() => (data.value?.report ? deriveEvaluationHumanSummary(data.value.report) : null));
const verdictClass: Record<string, string> = {
  ready: 'completed',
  'needs-fixes': 'pending',
  blocked: 'failed',
  'incomplete-check': 'pending',
};
const actionBadgeClass: Record<string, string> = {
  PASS: 'completed',
  REVISE: 'pending',
  REGENERATE: 'failed',
  HUMAN_REVIEW: 'pending',
};
const confidenceLabels: Record<string, string> = {
  high: '置信度：高',
  medium: '置信度：中',
  low: '置信度：低',
};
</script>

<template>
  <p v-if="error" class="alert error" role="alert">{{ error }}<button class="text-action" @click="load">重试</button></p>
  <p v-if="loading && !data" class="section-loading"><LoaderCircle class="spin" :size="17" />正在加载评测结果…</p>
  <p v-if="data?.historical" class="alert info">正在查看历史报告，不代表当前站点状态。</p>
  <section v-if="data && !data.report" class="panel empty-state"><FileText :size="30" /><h2>尚未生成有效报告</h2><p>任务仍在执行或尚未发起评测时，不显示零分。</p></section>
  <template v-if="data?.report">
    <section class="panel settings-panel report-overview-card">
      <div class="section-heading">
        <div class="human-eval-title">
          <h2 :class="data.report.quality === 'passed' ? 'success-text' : data.report.quality === 'failed' ? 'warning-text' : ''">
            {{ qualities[data.report.quality] }}
          </h2>
          <span v-if="humanSummary" class="status-badge" :class="verdictClass[humanSummary.verdict]">
            {{ evaluationVerdictLabels[humanSummary.verdict] }}
          </span>
          <span
            v-if="humanSummary?.recommendedAction"
            class="status-badge"
            :class="actionBadgeClass[humanSummary.recommendedAction] || 'pending'"
          >
            {{ recommendedActionLabels[humanSummary.recommendedAction] }}
          </span>
          <span
            v-if="humanSummary?.salesDemoReady !== undefined"
            class="status-badge"
            :class="humanSummary.salesDemoReady ? 'completed' : 'pending'"
          >
            {{ humanSummary.salesDemoReady ? '可作销售 Demo' : '暂不建议作 Demo' }}
          </span>
          <span v-if="humanSummary?.confidence" class="text-muted small-text">
            {{ confidenceLabels[humanSummary.confidence] || humanSummary.confidence }}
          </span>
          <span v-if="data.evaluation" class="text-muted small-text">
            {{ scopeName(data.evaluation.scope) }} · {{ formatDate(data.evaluation.createdAt) }}
          </span>
        </div>
        <button type="button" class="text-action" @click="liveComparison?.open(data.taskId)">
          <Columns2 :size="14" />实时站点对比
        </button>
      </div>

      <div class="report-compact-scores">
        <div v-if="typeof data.report.overallScore === 'number'" class="report-compact-score overall">
          <span>综合加权分</span>
          <strong>{{ data.report.overallScore }}</strong>
        </div>
        <div v-for="item in data.report.scores" :key="item.viewport" class="report-compact-score">
          <span>{{ names[item.viewport] || item.viewport }}</span>
          <strong>{{ item.value ?? '—' }}</strong>
        </div>
        <p v-if="humanSummary" class="human-eval-headline">{{ humanSummary.headline }}</p>
      </div>

      <p v-if="data.report.summary" class="report-summary-compact">{{ data.report.summary }}</p>

      <div v-if="humanSummary" class="human-eval-cols">
        <div class="human-eval-block">
          <h3>做得好的地方</h3>
          <ul v-if="humanSummary.highlights.length" class="task-text-list"><li v-for="item in humanSummary.highlights" :key="item">{{ item }}</li></ul>
          <p v-else class="text-muted small-text">暂无突出亮点记录，请参考具体评分。</p>
        </div>
        <div class="human-eval-block">
          <h3>建议优先调整</h3>
          <ul v-if="humanSummary.topFixes.length" class="task-text-list"><li v-for="item in humanSummary.topFixes" :key="item">{{ item }}</li></ul>
          <p v-else class="text-muted small-text">未发现必须修复的阻塞问题。</p>
        </div>
      </div>

      <p v-if="humanSummary?.unverifiedNote" class="alert info human-eval-note">{{ humanSummary.unverifiedNote }}</p>
      <p v-if="data.report.collectionTarget && data.report.collectionTarget.state !== 'complete'" class="alert info human-eval-note">
        资料 → 站点核验：{{ { complete: '通过', incomplete: '有缺失', unverified: '未验证', pending: '取证中' }[data.report.collectionTarget.state] }}（已核对 {{ data.report.collectionTarget.checkedPages }} / {{ data.report.collectionTarget.expectedPages }} 个来源路径，详情见下方核验明细）
      </p>
    </section>

    <section class="panel settings-panel">
      <div class="section-heading">
        <div class="report-issues-title">
          <h2>问题清单</h2>
          <span class="text-muted small-text">{{ data.report.issues.length }} 项</span>
        </div>
      </div>
      <p v-if="!data.report.issues.length" class="text-muted">没有已取证的问题。</p>
      <article v-for="(issue, index) in data.report.issues" :key="index" class="report-issue">
        <div class="issue-heading">
          <span class="status-badge" :class="issue.severity === 'minor' ? 'pending' : 'failed'">{{ severity[issue.severity] }}</span>
          <span v-if="issue.section" class="status-badge issue-section-badge">{{ issue.section }}</span>
          <h3>{{ issue.title }}</h3>
        </div>
        <p class="task-prose">{{ issue.detail }}</p>
        <p v-if="issue.fixInstruction" class="issue-fix-callout"><strong>修改指令：</strong>{{ issue.fixInstruction }}</p>
        <button v-if="issue.evidence.length" class="text-action issue-evidence-toggle" :aria-expanded="issueOpen === index" @click="issueOpen = issueOpen === index ? null : index">
          <ChevronDown v-if="issueOpen === index" :size="16" />
          <ChevronRight v-else :size="16" />
          {{ issueOpen === index ? '收起证据' : '查看相关证据' }}
        </button>
        <div v-if="issueOpen === index" class="evidence-grid">
          <template v-for="(file, fileIndex) in issue.evidence" :key="file">
            <button v-if="isImage(file)" class="evidence-preview-card" :aria-label="'预览' + label(file, fileIndex)" @click="viewer?.open(issueContexts, index, file)">
              <img :src="artifact(file)" loading="lazy" :alt="issue.title + '，' + label(file, fileIndex)" />
              <span>{{ label(file, fileIndex) }}<Image :size="13" /></span>
            </button>
            <a v-else :href="artifact(file)" download><span>{{ label(file, fileIndex) }}<Download :size="13" /></span></a>
          </template>
        </div>
      </article>
    </section>

    <section class="panel settings-panel task-section-stack dev-report-details">
      <div class="section-heading">
        <h2>研发与规则明细</h2>
        <span class="text-muted small-text">分项评分、覆盖范围、全量截图与 CHECKS 规则治理（按需展开）</span>
      </div>

      <Disclosure label="分项评分与依据">
        <div class="table-scroll">
          <table class="task-table">
            <thead><tr><th>指标 / 视口</th><th>评分</th><th>依据</th></tr></thead>
            <tbody>
              <tr v-for="(item, assessmentIndex) in data.report.assessments" :key="item.criterionId + item.viewport">
                <td>{{ data.rule?.criteria.find(c => c.id === item.criterionId)?.label || item.criterionId }}<span class="table-subtitle">{{ names[item.viewport] }}</span></td>
                <td>{{ item.score ?? '未验证' }}</td>
                <td class="wrapping-cell">
                  {{ item.reason }}
                  <div class="evidence-links">
                    <template v-for="(file, index) in item.evidence" :key="file">
                      <button v-if="isImage(file)" class="text-action" @click="viewer?.open(assessmentContexts, assessmentIndex, file)"><Image :size="13" />{{ label(file, index) }}</button>
                      <a v-else :href="artifact(file)" download>{{ label(file, index) }}<Download :size="12" /></a>
                    </template>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </Disclosure>

      <Disclosure :label="`覆盖范围（已验证 ${data.report.coverage.verified.length} · 未验证 ${data.report.coverage.unverified.length}）`">
        <div class="coverage-detail-stack">
          <div>
            <h3>未验证（{{ data.report.coverage.unverified.length }}）</h3>
            <ul v-if="data.report.coverage.unverified.length" class="task-text-list"><li v-for="text in data.report.coverage.unverified" :key="text">{{ text }}</li></ul>
            <p v-else class="text-muted">报告未列出未验证项。</p>
          </div>
          <div>
            <h3>已验证（{{ data.report.coverage.verified.length }}）</h3>
            <ul v-if="data.report.coverage.verified.length" class="task-text-list"><li v-for="text in data.report.coverage.verified" :key="text">{{ text }}</li></ul>
            <p v-else class="text-muted">无。</p>
          </div>
          <div v-if="data.report.coverage.outOfScope.length">
            <h3>范围之外（{{ data.report.coverage.outOfScope.length }}）</h3>
            <ul class="task-text-list"><li v-for="text in data.report.coverage.outOfScope" :key="text">{{ text }}</li></ul>
          </div>
        </div>
      </Disclosure>

      <Disclosure v-if="data.report.review" label="本轮复评与继承明细">
        <div class="dev-subblock">
          <div class="inline-actions">
            <a class="text-action" :href="`/api/v1/automation/reports/${data.report.review.baselineTaskId}`" target="_blank" rel="noopener noreferrer">基线报告 JSON<ExternalLink :size="14" /></a>
          </div>
          <p>复验 {{ data.report.review.targets.length }} 项原问题；本轮独立审查 {{ data.report.review.reviewedAssessments.length }} 项评分、{{ data.report.review.reviewedRequirements.length }} 项交付要求。</p>
          <p class="text-muted">程序核对当前证据一致后，继承 {{ data.report.review.inheritedAssessments.length }} 项评分、{{ data.report.review.inheritedRequirements.length }} 项交付判断<span v-if="inheritedPathCount">及 {{ inheritedPathCount }} 条静态路径的判断</span>。</p>
          <div v-if="data.report.rechecks?.length" class="table-scroll">
            <table class="task-table">
              <thead><tr><th>原问题</th><th>结论</th><th>依据</th></tr></thead>
              <tbody>
                <tr v-for="(item, index) in data.report.rechecks" :key="item.id">
                  <td class="wrapping-cell">{{ recheckContexts[index]?.title }}</td>
                  <td>{{ recheckStatus[item.status] }}</td>
                  <td class="wrapping-cell">
                    {{ item.reason }}
                    <div class="evidence-links">
                      <template v-for="(file, fileIndex) in item.evidence" :key="file">
                        <button v-if="isImage(file)" class="text-action" @click="viewer?.open(recheckContexts, index, file)"><Image :size="13" />{{ label(file, fileIndex) }}</button>
                        <a v-else :href="artifact(file)" download>{{ label(file, fileIndex) }}<Download :size="13" /></a>
                      </template>
                    </div>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </Disclosure>

      <Disclosure v-if="(data.report.completeness && data.taskId) || data.report.collectionTarget" label="全站完整度与来源核验">
        <div class="dev-subblock">
          <CompletenessReport v-if="data.report.completeness && data.taskId" :key="data.taskId" :task-id="data.taskId" />
          <div v-if="data.report.collectionTarget" class="collection-target-box">
            <p><strong>资料 → 站点核验：</strong>{{ { complete: '通过', incomplete: '有缺失', unverified: '未验证', pending: '取证中' }[data.report.collectionTarget.state] }}（已核对 {{ data.report.collectionTarget.checkedPages }} / {{ data.report.collectionTarget.expectedPages }} 个来源路径）</p>
            <ul class="task-text-list"><li v-for="check in data.report.collectionTarget.checks" :key="check.id">{{ check.sourcePath || check.requirementId || check.id }}：{{ { verified: '通过', missing: '有缺失', unverified: '未验证' }[check.status] }} · {{ check.reason }}</li></ul>
          </div>
        </div>
      </Disclosure>

      <Disclosure v-if="data.optimization || data.selectedRound?.brief || data.selectedRound?.progress" label="优化轮次与修复委托">
        <div class="dev-subblock">
          <div v-if="data.optimization" class="table-scroll">
            <div class="inline-actions"><button class="text-action" :disabled="selectedRound === null" @click="selectedRound = null">当前版本</button></div>
            <table class="task-table">
              <thead><tr><th>轮次</th><th>状态</th><th>PC / 移动端</th><th>主要变化</th><th /></tr></thead>
              <tbody>
                <tr v-for="round in data.optimization.rounds" :key="round.number">
                  <td>{{ round.number ? '修复 ' + round.number : '初评' }}</td>
                  <td>{{ taskStatusNames[round.status] }}</td>
                  <td>{{ round.scores ? round.scores.map(s => (names[s.viewport] || s.viewport) + ' ' + (s.value ?? '未验证')).join(' / ') : '待复评' }}</td>
                  <td class="wrapping-cell">{{ round.summary }}</td>
                  <td><button class="text-action" :disabled="loading" @click="selectedRound = round.number">查看本轮</button></td>
                </tr>
              </tbody>
            </table>
          </div>
          <pre v-if="data.selectedRound?.brief" class="task-technical">{{ data.selectedRound.brief }}</pre>
          <template v-if="data.selectedRound?.progress">
            <p class="task-prose">{{ data.selectedRound.progress.reason }}</p>
            <div v-for="group in ([['resolved', '已解决'], ['remaining', '仍存在'], ['unverified', '未验证'], ['introduced', '新增问题']] as const)" :key="group[0]">
              <strong>{{ group[1] }}</strong>
              <ul class="task-text-list"><li v-for="text in data.selectedRound.progress[group[0]]" :key="text">{{ text }}</li></ul>
            </div>
          </template>
        </div>
      </Disclosure>

      <div class="dev-gallery-block">
        <div class="section-heading">
          <button class="text-action" :aria-expanded="allEvidence" @click="allEvidence = !allEvidence">
            <ChevronDown v-if="allEvidence" :size="16" />
            <ChevronRight v-else :size="16" />
            全部截图（{{ images.length }}）
          </button>
          <a class="text-action" :href="`/api/v1/automation/reports/${data.taskId}`" target="_blank" rel="noopener noreferrer">报告 JSON<ExternalLink :size="14" /></a>
        </div>
        <template v-if="allEvidence">
          <div class="evidence-grid">
            <button v-for="(file, index) in visibleImages" :key="file.id" class="evidence-preview-card" :aria-label="'预览' + label(file.name, (page - 1) * 12 + index)" @click="openGallery(file.name)">
              <img :src="artifact(file.name)" loading="lazy" :alt="label(file.name, (page - 1) * 12 + index)" />
              <span>{{ label(file.name, (page - 1) * 12 + index) }}<Image :size="13" /></span>
            </button>
          </div>
          <TablePagination :page="page" :pages="pages" :total="images.length" @change="page = $event" />
        </template>
      </div>

      <Disclosure label="CHECKS 规则沉淀（研发治理）">
        <div class="dev-subblock">
          <div class="inline-actions">
            <span v-if="data.report.checksSnapshot" class="status-badge">CHECKS {{ data.report.checksSnapshot.ruleCount }} 规 · #{{ data.report.checksSnapshot.hash.slice(0, 8) }}</span>
            <button v-if="data.taskId" type="button" class="button secondary small" @click="openPromoteRule()">
              <ShieldCheck :size="14" />漏判/误判沉淀为规则
            </button>
          </div>
          <ul v-if="data.report.issues.length && data.taskId" class="checks-issue-promote-list">
            <li v-for="(issue, index) in data.report.issues" :key="index">
              <span>{{ issue.title }}</span>
              <button type="button" class="text-action" @click="openPromoteRule(issue)"><ShieldCheck :size="13" />沉淀为 CHECKS 规则</button>
            </li>
          </ul>
        </div>
      </Disclosure>
    </section>

    <EvidenceViewer v-if="data.taskId" ref="viewer" :task-id="data.taskId" :artifacts="data.report.artifacts" />
    <LiveSiteComparisonDialog :key="'report-live-' + taskId" ref="liveComparison" :task-id="taskId" :default-report-id="data.taskId" />
    <PromoteCheckRuleDialog ref="promoteDialog" />
  </template>
</template>

<style scoped>
.report-overview-card{display:flex;flex-direction:column;gap:14px}
.human-eval-title{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.human-eval-title h2{margin:0}
.report-compact-scores{display:flex;align-items:center;flex-wrap:wrap;gap:14px 24px}
.report-compact-score{display:flex;align-items:baseline;gap:8px;padding:8px 14px;border-radius:10px;background:var(--field);font-variant-numeric:tabular-nums}
.report-compact-score.overall{background:#eef4ff;border:1px solid #d4e3ff;color:#193b7a}
.report-compact-score.overall>span{color:#3b5a99}
.issue-section-badge{background:#f1f5f9;color:#475569;border:1px solid #e2e8f0}
.issue-fix-callout{margin:8px 0 0;padding:9px 12px;border-radius:8px;background:#f6f9ff;border-left:3px solid var(--blue);font-size:13px;line-height:1.65;color:#24344d}
.report-compact-score>span{font-size:12px;color:var(--muted)}
.report-compact-score>strong{font-size:26px;font-weight:700}
.human-eval-headline{margin:0;flex:1;min-width:220px;font-size:15px;font-weight:600;color:var(--ink);line-height:1.5}
.report-summary-compact{margin:0;font-size:13.5px;line-height:1.7;color:#3d495e;white-space:pre-wrap}
.human-eval-cols{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:14px;align-items:start}
.human-eval-block{background:var(--field);border:1px solid var(--line);border-radius:10px;padding:12px 14px}
.human-eval-block h3{margin:0 0 8px;font-size:13.5px;color:var(--ink)}
.human-eval-note{margin:0}
.report-issues-title{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.report-issues-title h2{margin:0}
.dev-subblock{display:flex;flex-direction:column;gap:12px}
.coverage-detail-stack{display:flex;flex-direction:column;gap:16px}
.coverage-detail-stack h3{font-size:13.5px;margin:0 0 6px}
.dev-gallery-block>.section-heading{margin-bottom:0}
.checks-issue-promote-list{margin:0;padding-left:18px;display:flex;flex-direction:column;gap:6px;font-size:13px}
.checks-issue-promote-list li{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
</style>
