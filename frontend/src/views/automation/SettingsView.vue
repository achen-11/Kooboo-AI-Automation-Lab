<script setup lang="ts">
import { notify } from '../../lib/notifications';
import { openUpdatePanel } from '../../lib/updates';
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { Save, Copy, LoaderCircle, Eye, EyeOff, RefreshCw, Download, LogIn, CheckCircle2 } from '@lucide/vue';
import Disclosure from '../../components/Disclosure.vue';
import CompletenessSettings from '../../components/CompletenessSettings.vue';
import BillingSettings from '../../components/BillingSettings.vue';
import BaseSelect from '../../components/BaseSelect.vue';
import EnvironmentSettings from '../SettingsView.vue';
import { api, message, platform } from '../../api';
import { workspace, refresh } from './common';
import { activeScenarios, defaultAgySettings, defaultAutomationSettings, defaultOptimizationPolicy, scenarios, type AgyAuthMode, type AgyEffort, type AgySettings, type AutomationSettings, type EvaluationBackend } from '../../../../shared/automation';
import type { HarnessCatalog, HarnessSettingBinding, HarnessSopKey } from '../../../../shared/harness';
import type { AgyRuntimeStatus, PublicSettings } from '../../../../shared/types';

const form = ref<AutomationSettings>(structuredClone(defaultAutomationSettings));
const error = ref(''), busy = ref(false), resetBusy = ref(false), saved = ref('');
const harnessBindings = ref<HarnessSettingBinding[]>([]);
const bindingByKey = computed(() => {
  const map = new Map<HarnessSopKey, HarnessSettingBinding>();
  for (const item of harnessBindings.value) map.set(item.key, item);
  return map;
});
const settingsTabs = [
  { id: 'runtime', label: '任务执行' },
  { id: 'environment', label: 'Kooboo 连接' },
  { id: 'model', label: '评测模型' },
  { id: 'followup', label: 'AI 跟进' },
  { id: 'completeness', label: '全站交付' },
  { id: 'billing', label: '费用' },
  { id: 'prompts', label: '场景提示词' },
  { id: 'api', label: '外部 API' },
] as const;
const SETTINGS_TAB_STORAGE_KEY = 'automation-settings-tab';
const storedTab = typeof window !== 'undefined' ? window.sessionStorage.getItem(SETTINGS_TAB_STORAGE_KEY) : '';
const initialTab = settingsTabs.some(item => item.id === storedTab) ? storedTab! : 'runtime';
const tab = ref(initialTab), scenario = ref<keyof typeof scenarios>('materials');
const environmentEditor = ref<{ dirty: boolean }>();
const reveal = ref<Record<string, boolean>>({});
const evaluationBackend = ref<EvaluationBackend>('codex');
const evaluationModel = ref({ name: '', endpoint: '', apiKey: '' });
const agyForm = ref<AgySettings>({ ...defaultAgySettings });
const geminiApiKeyInput = ref('');
const clearGeminiApiKey = ref(false);
const agyCustomModelMode = ref(false);
const agyStatus = ref<AgyRuntimeStatus | null>(null);
const agyStatusLoading = ref(false);
const agyInstalling = ref(false);
const agyLoginBusy = ref(false);
const agyLoginInfo = ref<{ launched: boolean; command: string; message: string } | null>(null);
const modelError = ref('');
const savedModel = ref('');
const modelFields = () => ({
  backend: evaluationBackend.value,
  name: evaluationModel.value.name,
  endpoint: evaluationModel.value.endpoint,
  agy: agyForm.value,
});
const modelDirty = computed(
  () =>
    Boolean(evaluationModel.value.apiKey)
    || Boolean(geminiApiKeyInput.value)
    || clearGeminiApiKey.value
    || savedModel.value !== JSON.stringify(modelFields()),
);
const settingsDirty = computed(() => Boolean(saved.value) && saved.value !== JSON.stringify(form.value));
const isAutomationFormTab = computed(() => ['runtime', 'prompts', 'followup', 'completeness'].includes(tab.value));
const dirty = computed(() => settingsDirty.value || modelDirty.value || Boolean(environmentEditor.value?.dirty));
defineExpose({ dirty });
const modelTesting = ref(false);
const agyModelsList = computed(() => agyStatus.value?.models?.length ? agyStatus.value.models : [
  { slug: 'gemini-3.8-flash-medium', label: 'Gemini 3.8 Flash (Medium)' },
  { slug: 'gemini-3.8-flash-high', label: 'Gemini 3.8 Flash (High)' },
  { slug: 'gemini-3.8-flash-low', label: 'Gemini 3.8 Flash (Low)' },
  { slug: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
  { slug: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)' },
  { slug: 'gemini-4-argon-high', label: 'Gemini 4 Argon (High)' },
  { slug: 'gemini-4-carbon-medium', label: 'Gemini 4 Carbon (Medium)' },
  { slug: 'gemini-3.1-pro-high', label: 'Gemini 3.1 Pro (High)' },
]);
const agyModelSelectOptions = computed(() => [
  ...agyModelsList.value.map(item => ({ value: item.slug, label: `${item.label} (${item.slug})` })),
  { value: '__custom__', label: '手动输入其他模型 slug…' },
]);
const agySelectValue = computed({
  get: () => {
    if (agyCustomModelMode.value) return '__custom__';
    return agyModelsList.value.some(m => m.slug === agyForm.value.model) ? agyForm.value.model : '__custom__';
  },
  set: (value: string) => {
    if (value === '__custom__') {
      agyCustomModelMode.value = true;
    } else {
      agyCustomModelMode.value = false;
      agyForm.value.model = value;
    }
  },
});
const agyEffortOptions: Array<{ value: AgyEffort; label: string }> = [
  { value: '', label: '默认（由模型决定）' },
  { value: 'low', label: 'low（快速）' },
  { value: 'medium', label: 'medium（均衡）' },
  { value: 'high', label: 'high（深度）' },
  { value: 'xhigh', label: 'xhigh（极高）' },
  { value: 'max', label: 'max（最高）' },
];
const agySourceLabels: Record<AgyRuntimeStatus['source'], string> = {
  managed: '项目隔离内置（.data/agy-runtime）',
  system: '系统已安装',
  custom: '自定义路径',
  missing: '未安装',
};

function selectTab(nextTab: string): void {
  if (nextTab === tab.value) return;
  if (tab.value === 'environment' && environmentEditor.value?.dirty && !window.confirm('Kooboo 连接页有未保存的修改，切换标签页后将丢失，确定继续？')) return;
  if (tab.value === 'model' && modelDirty.value && !window.confirm('评测模型有未保存的修改，切换标签页后将丢失，确定继续？')) return;
  tab.value = nextTab;
  if (nextTab === 'model' && !agyStatus.value && !agyStatusLoading.value) void loadAgyStatus();
  try { window.sessionStorage.setItem(SETTINGS_TAB_STORAGE_KEY, nextTab); } catch { /* ignore storage quota */ }
}

const apiExample = `GET ${window.location.origin}/api/v1/automation/reports?externalSource=your-admin&externalId=your-record\nAuthorization: Bearer <报告读取令牌>`;
const importRequestExample = `POST ${window.location.origin}/api/v1/resources/import\nAuthorization: Bearer <资源导入令牌>\nContent-Type: application/json`;
const importExample = JSON.stringify([{ name: '资源名称', scenario: 'upgrade', description: '资料说明', contentUrl: 'https://example.com', referenceUrl: 'https://ref.example.com', externalSource: 'your-admin', externalId: 'record-001', siteName: 'salon', subDomain: 'salon_public', rootDomain: '-shawnchen-hk.kooboo.io', skipSourceTransfer: false, files: [] }], null, 2);

async function loadHarnessBindings() {
  try {
    const catalog = await api<HarnessCatalog>('/automation/harness');
    harnessBindings.value = catalog.bindings || [];
  } catch { /* non-blocking if backend has not reloaded */ }
}

function normalizeResponsesEndpoint(raw: string) {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return 'https://api.deepseek.com/responses';
  return trimmed.replace(/\/chat\/completions$/, '/responses');
}

async function loadAgyStatus() {
  agyStatusLoading.value = true;
  try {
    const status = await api<AgyRuntimeStatus>('/automation/agy/status');
    agyStatus.value = status;
    platform.agyReady = status.installed;
  } catch (reason) {
    modelError.value = message(reason);
  } finally {
    agyStatusLoading.value = false;
  }
}

async function installAgy(force = false) {
  agyInstalling.value = true;
  modelError.value = '';
  try {
    const status = await api<AgyRuntimeStatus>('/automation/agy/install', {
      method: 'POST',
      body: JSON.stringify({ force }),
    });
    agyStatus.value = status;
    platform.agyReady = status.installed;
    notify.success(`agy CLI ${status.version || ''} 安装并自检通过`);
  } catch (reason) {
    modelError.value = message(reason);
  } finally {
    agyInstalling.value = false;
  }
}

async function startAgyOAuthLogin() {
  agyLoginBusy.value = true;
  modelError.value = '';
  try {
    const info = await api<{ launched: boolean; command: string; message: string }>('/automation/agy/oauth-login', {
      method: 'POST',
    });
    agyLoginInfo.value = info;
    if (info.launched) notify.info('已打开系统终端引导 Google 登录，完成后请点击“重新检测登录”');
  } catch (reason) {
    modelError.value = message(reason);
  } finally {
    agyLoginBusy.value = false;
  }
}

async function load() {
  await refresh();
  if (workspace.error) throw new Error(workspace.error);
  form.value = JSON.parse(JSON.stringify(workspace.settings));form.value.showExecutionBrowser??=false;form.value.optimization={...defaultOptimizationPolicy,...form.value.optimization};
  saved.value = JSON.stringify(form.value);
  evaluationBackend.value = form.value.evaluationBackend === 'agy' ? 'agy' : 'codex';
  const endpoint = form.value.evaluationEndpoint || platform.settings?.model.endpoint || 'https://api.deepseek.com/responses';
  evaluationModel.value = {
    name: form.value.evaluationModel || 'deepseek-flash',
    endpoint: normalizeResponsesEndpoint(endpoint),
    apiKey: '',
  };
  agyForm.value = {
    ...defaultAgySettings,
    ...form.value.agy,
    authMode: form.value.agy?.authMode === 'gemini-api-key' ? 'gemini-api-key' : 'oauth',
    model: form.value.agy?.model || defaultAgySettings.model,
    effort: form.value.agy?.effort || '',
    baseUrl: form.value.agy?.baseUrl || '',
    binaryPath: form.value.agy?.binaryPath || '',
  };
  geminiApiKeyInput.value = '';
  clearGeminiApiKey.value = false;
  agyCustomModelMode.value = false;
  savedModel.value = JSON.stringify(modelFields());
  void loadHarnessBindings();
  void loadAgyStatus();
}
function onKeydown(event: KeyboardEvent): void {
  if (event.defaultPrevented || event.isComposing || !(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== 's') return;
  if (document.querySelector('dialog[open]')) return;
  if (isAutomationFormTab.value && settingsDirty.value && !busy.value) {
    event.preventDefault();
    void save();
  } else if (tab.value === 'model' && modelDirty.value && !busy.value && !modelTesting.value && saved.value) {
    event.preventDefault();
    void saveModel();
  }
}
onMounted(() => {
  window.addEventListener('keydown', onKeydown);
  void load().catch(reason => { error.value = message(reason); });
});
onBeforeUnmount(() => { window.removeEventListener('keydown', onKeydown); });

function discardFormChanges(): void {
  if (!saved.value) return;
  form.value = JSON.parse(saved.value) as AutomationSettings;
  error.value = '';
  notify.info('已放弃未保存的修改');
}

async function save() {
  busy.value = true; error.value = '';
  try {
    form.value = await api<AutomationSettings>('/automation/settings', { method: 'PUT', body: JSON.stringify(form.value) });
    saved.value = JSON.stringify(form.value);
    await refresh();
    await loadHarnessBindings();
    notify.success('设置已保存');
  } catch (reason) { error.value = message(reason); }
  finally { busy.value = false; }
}

async function resetSop(key: Exclude<HarnessSopKey, 'delivery.sop'>) {
  resetBusy.value = true; error.value = '';
  try {
    const result = await api<{ settings: AutomationSettings; bindings: HarnessSettingBinding[] }>('/automation/harness/reset', {
      method: 'POST',
      body: JSON.stringify({ key }),
    });
    harnessBindings.value = result.bindings;
    if (key === 'followup.sop') form.value.followup.sop = result.settings.followup.sop;
    else if (key === 'optimization.sop' && form.value.optimization && result.settings.optimization) form.value.optimization.sop = result.settings.optimization.sop;
    else if (key === 'completeness.sop' && form.value.completeness && result.settings.completeness) form.value.completeness.sop = result.settings.completeness.sop;
    await refresh();
    saved.value = JSON.stringify(form.value);
    notify.success('已恢复为新版内置规则');
  } catch (reason) { error.value = message(reason); }
  finally { resetBusy.value = false; }
}

async function saveModel() {
  busy.value = true; error.value = ''; modelError.value = '';
  const input = {
    name: evaluationModel.value.name.trim() || 'deepseek-flash',
    endpoint: normalizeResponsesEndpoint(evaluationModel.value.endpoint),
    apiKey: evaluationModel.value.apiKey,
  };
  const nextAgy: AgySettings = {
    authMode: agyForm.value.authMode === 'gemini-api-key' ? 'gemini-api-key' : 'oauth',
    model: agyForm.value.model.trim() || defaultAgySettings.model,
    effort: agyForm.value.effort || '',
    baseUrl: agyForm.value.baseUrl?.trim() || '',
    binaryPath: agyForm.value.binaryPath?.trim() || '',
  };
  let keySaved = false;
  try {
    const legacyModelEndpoint = !platform.settings?.model.endpoint || /\/chat\/completions\/?$/.test(platform.settings.model.endpoint);
    const shouldSavePlatformSettings =
      Boolean(input.apiKey)
      || (evaluationBackend.value === 'codex' && legacyModelEndpoint)
      || Boolean(geminiApiKeyInput.value)
      || clearGeminiApiKey.value;
    if (shouldSavePlatformSettings) {
      const current = await api<PublicSettings>('/settings');
      platform.settings = await api<PublicSettings>('/settings', {
        method: 'PUT',
        body: JSON.stringify({
          threshold: current.threshold, paused: current.paused, execution: current.execution,
          model: { endpoint: input.endpoint, name: input.name, apiKey: input.apiKey || '' },
          ...(geminiApiKeyInput.value || clearGeminiApiKey.value
            ? {
                agyAuth: {
                  ...(geminiApiKeyInput.value ? { geminiApiKey: geminiApiKeyInput.value } : {}),
                  ...(clearGeminiApiKey.value ? { clearGeminiApiKey: true } : {}),
                },
              }
            : {}),
          environments: current.environments.map(env => ({ ...env, token: '' })),
        }),
      });
      evaluationModel.value.apiKey = '';
      geminiApiKeyInput.value = '';
      clearGeminiApiKey.value = false;
      keySaved = true;
    }
    const current = await api<AutomationSettings>('/automation/settings');
    const result = await api<AutomationSettings>('/automation/settings', {
      method: 'PUT',
      body: JSON.stringify({
        ...current,
        evaluationBackend: evaluationBackend.value,
        evaluationModel: input.name,
        evaluationEndpoint: input.endpoint,
        agy: nextAgy,
      }),
    });
    workspace.settings = result;
    form.value.evaluationBackend = result.evaluationBackend;
    form.value.evaluationModel = result.evaluationModel;
    form.value.evaluationEndpoint = result.evaluationEndpoint;
    form.value.agy = result.agy ? { ...result.agy } : { ...nextAgy };
    evaluationBackend.value = result.evaluationBackend === 'agy' ? 'agy' : 'codex';
    evaluationModel.value.name = result.evaluationModel;
    evaluationModel.value.endpoint = normalizeResponsesEndpoint(result.evaluationEndpoint);
    agyForm.value = { ...defaultAgySettings, ...result.agy };
    const baseline = JSON.parse(saved.value) as AutomationSettings;
    baseline.evaluationBackend = result.evaluationBackend;
    baseline.evaluationModel = result.evaluationModel;
    baseline.evaluationEndpoint = result.evaluationEndpoint;
    baseline.agy = form.value.agy;
    saved.value = JSON.stringify(baseline);
    savedModel.value = JSON.stringify(modelFields());
    void loadAgyStatus();
    notify.success('评测模型配置已保存');
  } catch (reason) {
    modelError.value = (keySaved ? '密钥已保存，模型配置保存失败：' : '') + message(reason);
  } finally { busy.value = false; }
}

async function testModel(override?: { backend?: EvaluationBackend; authMode?: AgyAuthMode }) {
  modelTesting.value = true; error.value = ''; modelError.value = '';
  try {
    const result = await api<{ backend?: string; authMode?: string; model: string; latencyMs: number }>('/automation/model/test', {
      method: 'POST',
      ...(override ? { body: JSON.stringify(override) } : {}),
    });
    const routeLabel = result.backend === 'agy'
      ? `agy · ${result.authMode === 'gemini-api-key' ? 'Gemini API Key' : 'Google OAuth'}`
      : 'Codex';
    notify.success(`图片识别与工具读取通过 · ${routeLabel} · ${result.model} · ${(result.latencyMs / 1000).toFixed(1)} 秒`);
  } catch (reason) { modelError.value = message(reason); }
  finally { modelTesting.value = false; }
}

async function copy(text: string) {
  try { await navigator.clipboard.writeText(text); notify.success('已复制'); }
  catch { error.value = '无法访问剪贴板，请手动选择复制'; }
}
</script>

<template><header class="page-header"><div><h1>系统设置</h1></div><div class="settings-header-actions"><button class="button secondary" @click="openUpdatePanel">检查更新</button><button v-if="isAutomationFormTab" class="button primary" :disabled="busy||!settingsDirty" @click="save"><LoaderCircle v-if="busy" class="spin" :size="16" /><Save v-else :size="16" />保存设置</button></div></header><div class="segmented view-tabs"><button v-for="item in settingsTabs" :key="item.id" :class="{selected:tab===item.id}" @click="selectTab(item.id)">{{item.label}}</button></div><p v-if="error" class="alert error" role="alert">{{error}}</p>
<form v-if="tab==='runtime'" @submit.prevent="save"><section class="panel settings-panel"><h2>自动执行队列</h2><div class="choice-grid"><label class="choice-card" :class="{chosen:form.enabled}"><input v-model="form.enabled" type="radio" :value="true" /><span><strong>持续执行</strong><small>服务自动补入排队任务</small></span></label><label class="choice-card" :class="{chosen:!form.enabled}"><input v-model="form.enabled" type="radio" :value="false" /><span><strong>暂停队列</strong><small>已开始的任务继续，保留排队任务</small></span></label></div><div class="form-grid three-columns"><label class="field"><span>生成并发数</span><input v-model.number="form.generationConcurrency" class="input" type="number" min="1" max="10" required /></label><label class="field"><span>评测并发数</span><input v-model.number="form.evaluationConcurrency" class="input" type="number" min="1" max="5" required /></label><label class="field"><span>单任务时限（分钟）</span><input v-model.number="form.timeoutMinutes" class="input" type="number" min="1" max="240" required /></label></div></section><section class="panel settings-panel"><h2>后置流程开关</h2><div class="settings-stack"><label class="check-label"><input v-model="form.autoEvaluate" type="checkbox" />生成完成后自动创建独立评测任务</label><p class="text-muted small-text">关闭后新建任务默认“仅生成（不评测）”，不再默认开启自动优化；可直接查看生成站或直接跨环境交付，仍可随时在单任务手动发起评测。</p></div></section><section class="panel settings-panel"><h2>本机运行</h2><div class="resource-meta"><div><span>API 与队列服务</span><p>{{platform.online?'已连接':'未连接'}}</p></div><div><span>浏览器运行环境</span><p>{{platform.browserReady?'已安装':'待安装'}}</p></div><div><span>agy CLI 环境</span><p>{{platform.agyReady?'已安装':'未安装'}}</p></div><div><span>任务数据</span><p>SQLite 持久化</p></div></div><p class="text-muted">生成执行由服务保持 Kooboo AI Chat 页面运行；关闭管理页面不影响队列。执行异常会交给内置 AI 查证和跟进；确实无法继续时提供中断原因和下一步。</p><Disclosure label="高级设置"><label class="check-label"><input v-model="form.showExecutionBrowser" type="checkbox" />显示执行浏览器窗口</label><p class="text-muted">用于生成和 AI 跟进排障，仅影响新启动的执行会话。</p></Disclosure></section></form>
<section v-if="tab==='runtime'&&form.optimization" class="panel settings-panel"><h2>站点自动优化默认值</h2><div class="form-grid three-columns"><label class="field"><span>双端目标分数</span><input v-model.number="form.optimization.targetScore" class="input" type="number" min="1" max="100" required /></label><label class="field"><span>最多修复轮数</span><input v-model.number="form.optimization.maxRounds" class="input" type="number" min="1" max="10" required /></label><label class="field"><span>费用上限（元，可选）</span><input :value="form.optimization.maxCostCny??''" class="input" type="number" min="0.0001" step="any" placeholder="不设置" @input="form.optimization.maxCostCny=($event.target as HTMLInputElement).value===''?null:Number(($event.target as HTMLInputElement).value)" /></label></div><div class="opt-policy-card"><label class="check-label"><input v-model="form.optimization.autoRegenerateOnReject" type="checkbox" />严重不合格 / 建议重建（REGENERATE）时允许自动推翻重建新站点</label><p class="text-muted small-text">仅当评测建议 <code>REGENERATE</code> 或存在整体结构/廉价模板感严重缺陷时触发，从零创建新站并保留原站与历史报告作对比。</p><label v-if="form.optimization.autoRegenerateOnReject" class="field opt-regen-field"><span>最多自动重建次数（0–3）</span><input v-model.number="form.optimization.maxRegenerates" class="input" type="number" min="0" max="3" /></label></div><Disclosure label="优化 Skill / SOP"><div v-if="bindingByKey.get('optimization.sop')" class="harness-sop-bar"><span class="status-badge" :class="bindingByKey.get('optimization.sop')?.customized ? 'pending' : 'completed'">{{ bindingByKey.get('optimization.sop')?.customized ? '当前使用自定义规则' : bindingByKey.get('optimization.sop')?.migratedLegacy ? '已自动同步至新版内置' : '使用新版内置 Harness' }}</span><div class="harness-sop-actions"><a class="text-action" href="#/harness">查看 AI 蓝图</a><button v-if="bindingByKey.get('optimization.sop')?.customized" type="button" class="text-action" :disabled="resetBusy" @click="resetSop('optimization.sop')">恢复为新版内置</button></div></div><textarea v-model="form.optimization.sop" class="input code-editor" rows="12" /></Disclosure><p class="text-muted">仅用于明确开启自动优化的新任务。费用上限在模型阶段之间检查；已开始的调用可能继续产生费用。</p></section>
<section v-if="tab==='followup'" class="panel settings-panel"><h2>流程跟进 Agent</h2><label class="check-label"><input v-model="form.followup.enabled" type="checkbox" />自动处理准备、生成、交接和评测中的异常</label><div class="form-grid"><label class="field"><span>跟进并发数</span><input v-model.number="form.followup.concurrency" class="input" type="number" min="1" max="3" /></label><label class="field"><span>最多跟进次数</span><input v-model.number="form.followup.maxAttempts" class="input" type="number" min="1" max="20" /></label><label class="field"><span>跟进累计执行时限（分钟）</span><input v-model.number="form.followup.maxMinutes" class="input" type="number" min="1" max="120" /></label><label class="field"><span>跟进累计 token 预算</span><input v-model.number="form.followup.maxTokens" class="input" type="number" min="1000" max="1000000000" /></label><label class="field"><span>最多模型请求次数</span><input v-model.number="form.followup.maxRequests" class="input" type="number" min="1" max="1000" /></label></div><div class="field"><span>跟进 Skill / SOP</span><div v-if="bindingByKey.get('followup.sop')" class="harness-sop-bar"><span class="status-badge" :class="bindingByKey.get('followup.sop')?.customized ? 'pending' : 'completed'">{{ bindingByKey.get('followup.sop')?.customized ? '当前使用自定义规则' : bindingByKey.get('followup.sop')?.migratedLegacy ? '已自动同步至新版内置' : '使用新版内置 Harness' }}</span><div class="harness-sop-actions"><a class="text-action" href="#/harness">查看 AI 蓝图</a><button v-if="bindingByKey.get('followup.sop')?.customized" type="button" class="text-action" :disabled="resetBusy" @click="resetSop('followup.sop')">恢复为新版内置</button></div></div><textarea v-model="form.followup.sop" class="input code-editor" rows="18" /></div><p class="text-muted">使用已配置的评测模型（agy / Codex），以独立会话跟进。仅累计跟进 Agent 实际执行的时间，排队、定时等待、Kooboo 生成和独立评测均不计入。首次介入时固定本任务的 SOP 与预算；修改用于后续任务，点击恢复会采用新设置，但不清零累计用量、次数或活动时间。每次上游调用前检查额度并限制输出；未知用量保留预占。预占是接入估算，不能保证第三方计费 token 绝对不超额。系统保留每次决策和工具结果。</p></section>
<CompletenessSettings v-if="tab==='completeness'&&form.completeness" v-model="form.completeness" :binding="bindingByKey.get('completeness.sop')" :reset-busy="resetBusy" @reset="resetSop('completeness.sop')" />
<BillingSettings v-if="tab==='billing'"/>
<div v-if="tab==='environment'" class="embedded-settings"><EnvironmentSettings ref="environmentEditor" :environments-only="true" /></div>
<form v-if="tab==='model'" class="panel settings-panel settings-stack" @submit.prevent="saveModel">
  <h2>评测模型与运行底座</h2>
  <div class="choice-grid">
    <label class="choice-card" :class="{chosen:evaluationBackend==='agy'}">
      <input v-model="evaluationBackend" type="radio" value="agy" :disabled="busy||modelTesting||!saved" />
      <span><strong>Antigravity CLI (agy · Gemini)</strong><small>支持 Google 账号 OAuth 与 AI Studio Gemini API Key 双路线</small></span>
    </label>
    <label class="choice-card" :class="{chosen:evaluationBackend==='codex'}">
      <input v-model="evaluationBackend" type="radio" value="codex" :disabled="busy||modelTesting||!saved" />
      <span><strong>Codex CLI（OpenAI Responses）</strong><small>用于 DeepSeek 等 OpenAI Responses 协议模型</small></span>
    </label>
  </div>

  <p v-if="modelError" class="alert error" role="alert">{{modelError}}</p>

  <template v-if="evaluationBackend==='agy'">
    <div class="agy-status-box">
      <div class="agy-status-header">
        <div>
          <strong>agy CLI 运行环境</strong>
          <div class="agy-status-badges">
            <span class="status-badge" :class="agyStatus?.installed ? 'completed' : 'failed'">
              <i />{{agyStatusLoading ? '检测中…' : agyStatus?.installed ? `已安装 ${agyStatus.version || ''}` : '未安装'}}
            </span>
            <span v-if="agyStatus?.installed" class="status-badge">
              {{agySourceLabels[agyStatus.source]}}
            </span>
          </div>
        </div>
        <div class="toolbar-actions">
          <button type="button" class="button secondary" :disabled="agyInstalling||agyStatusLoading" @click="loadAgyStatus">
            <RefreshCw :size="15" :class="{spin:agyStatusLoading}" />刷新检测
          </button>
          <button
            type="button"
            :class="agyStatus?.installed ? 'button secondary' : 'button primary'"
            :disabled="agyInstalling||busy"
            @click="installAgy(Boolean(agyStatus?.installed && agyStatus?.source === 'managed'))"
          >
            <LoaderCircle v-if="agyInstalling" class="spin" :size="15" /><Download v-else :size="15" />
            {{agyInstalling ? '正在安装…' : agyStatus?.installed ? '重新安装到项目目录' : '一键自动安装 agy'}}
          </button>
        </div>
      </div>
      <p v-if="agyStatus?.installed" class="text-muted small-text agy-path-note">当前使用路径：<code>{{agyStatus.binaryPath}}</code></p>
      <p v-else class="text-muted small-text agy-path-note">安装器会将 <code>agy</code> 自动安装至项目隔离目录 <code>{{agyStatus?.managedBinDir || '.data/agy-runtime/bin'}}</code>（支持 macOS 与 Windows，不修改全局 shell 配置）。请确保本机网络代理已连通 Google。</p>
    </div>

    <div class="field">
      <span>认证路线（两条路线可同时配置、互不覆盖）</span>
      <div class="choice-grid">
        <label class="choice-card" :class="{chosen:agyForm.authMode==='oauth'}">
          <input v-model="agyForm.authMode" type="radio" value="oauth" :disabled="busy||modelTesting||!saved" />
          <span>
            <strong>Google 账号 OAuth</strong>
            <small>复用本机 Antigravity / Google 账号登录态</small>
          </span>
        </label>
        <label class="choice-card" :class="{chosen:agyForm.authMode==='gemini-api-key'}">
          <input v-model="agyForm.authMode" type="radio" value="gemini-api-key" :disabled="busy||modelTesting||!saved" />
          <span>
            <strong>Gemini API Key（AI Studio / Ultra 额度）</strong>
            <small>免浏览器登录，走 Gemini API 独立计费与硬预算拦截</small>
          </span>
        </label>
      </div>
    </div>

    <div v-if="agyForm.authMode==='oauth'" class="agy-auth-card">
      <div class="agy-status-header">
        <div>
          <strong>Google OAuth 登录状态</strong>
          <div class="agy-status-badges">
            <span class="status-badge" :class="agyStatus?.oauthReady ? 'completed' : 'unscored'">
              <i />{{agyStatus?.oauthReady ? 'OAuth 已就绪' : '未登录或需刷新'}}
            </span>
          </div>
          <p v-if="agyStatus && !agyStatus.oauthReady && agyStatus.oauthError" class="text-muted small-text">{{agyStatus.oauthError}}</p>
        </div>
        <div class="toolbar-actions">
          <button type="button" class="button secondary" :disabled="agyLoginBusy||!agyStatus?.installed" @click="startAgyOAuthLogin">
            <LoaderCircle v-if="agyLoginBusy" class="spin" :size="15" /><LogIn v-else :size="15" />启动 Google 账号登录
          </button>
          <button type="button" class="button secondary" :disabled="agyStatusLoading" @click="loadAgyStatus">
            <CheckCircle2 :size="15" />重新检测登录
          </button>
        </div>
      </div>
      <div v-if="agyLoginInfo" class="alert info">
        <span>{{agyLoginInfo.message}} 手动终端命令：<code>{{agyLoginInfo.command}}</code></span>
        <button type="button" class="icon-button" aria-label="复制登录命令" @click="copy(agyLoginInfo.command)"><Copy :size="15" /></button>
      </div>
    </div>

    <div v-else class="agy-auth-card settings-stack">
      <div class="field">
        <span>Gemini API Key <small>{{clearGeminiApiKey ? '保存后将清除' : platform.settings?.agyAuth.hasGeminiApiKey ? '已加密保存，留空保留' : '尚未配置'}}</small></span>
        <div class="input-with-action">
          <input
            v-model="geminiApiKeyInput"
            aria-label="Gemini API Key"
            :type="reveal.geminiKey ? 'text' : 'password'"
            autocomplete="new-password"
            :placeholder="platform.settings?.agyAuth.hasGeminiApiKey ? '输入新 Gemini API Key 可替换当前密钥' : '填写 AI Studio Gemini API Key'"
            :disabled="busy||modelTesting||!saved"
            @input="clearGeminiApiKey = false"
          />
          <button type="button" class="icon-button" :aria-label="reveal.geminiKey ? '隐藏 Gemini 密钥' : '显示 Gemini 密钥'" @click="reveal.geminiKey = !reveal.geminiKey"><EyeOff v-if="reveal.geminiKey" :size="18" /><Eye v-else :size="18" /></button>
          <button v-if="platform.settings?.agyAuth.hasGeminiApiKey && !clearGeminiApiKey" type="button" class="button secondary" :disabled="busy||modelTesting" @click="clearGeminiApiKey = true; geminiApiKeyInput = ''">清除密钥</button>
        </div>
      </div>
      <label class="field">
        <span>自定义 Gemini API 地址（可选，留空直连 Google AI Studio）</span>
        <input v-model="agyForm.baseUrl" class="input" type="url" placeholder="https://generativelanguage.googleapis.com" :disabled="busy||modelTesting||!saved" />
      </label>
    </div>

    <div class="form-grid">
      <label class="field">
        <span>Gemini 模型</span>
        <BaseSelect v-model="agySelectValue" :options="agyModelSelectOptions" :disabled="busy||modelTesting||!saved" />
      </label>
      <label class="field">
        <span>推理强度（Effort）</span>
        <BaseSelect v-model="agyForm.effort" :options="agyEffortOptions" :disabled="busy||modelTesting||!saved" />
      </label>
    </div>
    <label v-if="agySelectValue==='__custom__'" class="field">
      <span>自定义模型 Slug</span>
      <input v-model="agyForm.model" class="input" placeholder="例如 gemini-3.8-flash-medium" required :disabled="busy||modelTesting||!saved" />
    </label>

    <Disclosure label="高级路径设置">
      <label class="field">
        <span>自定义 agy 可执行文件路径（可选，留空自动探测项目目录与系统 PATH）</span>
        <input v-model="agyForm.binaryPath" class="input" placeholder="留空自动使用项目内置或系统 PATH 中的 agy" :disabled="busy||modelTesting||!saved" />
      </label>
    </Disclosure>

    <div class="model-actions">
      <button class="button primary" :disabled="busy||modelTesting||!saved||!modelDirty"><LoaderCircle v-if="busy" class="spin" :size="16" /><Save v-else :size="16" />保存配置</button>
      <button type="button" class="button secondary" :disabled="busy||modelTesting||!saved||modelDirty||!agyStatus?.installed" :title="modelDirty?'请先保存修改':'真实发送 PNG 与工具读取测试'" @click="testModel()"><LoaderCircle v-if="modelTesting" class="spin" :size="16" />{{modelTesting?'测试中…':'测试当前配置（识图与工具）'}}</button>
      <button
        v-if="agyForm.authMode==='oauth' && platform.settings?.agyAuth.hasGeminiApiKey"
        type="button"
        class="button secondary"
        :disabled="busy||modelTesting||!saved||modelDirty||!agyStatus?.installed"
        @click="testModel({ backend: 'agy', authMode: 'gemini-api-key' })"
      >
        单独测试 API Key 路线
      </button>
      <button
        v-if="agyForm.authMode==='gemini-api-key' && agyStatus?.oauthReady"
        type="button"
        class="button secondary"
        :disabled="busy||modelTesting||!saved||modelDirty||!agyStatus?.installed"
        @click="testModel({ backend: 'agy', authMode: 'oauth' })"
      >
        单独测试 OAuth 路线
      </button>
    </div>
  </template>

  <template v-else>
    <div class="form-grid">
      <label class="field"><span>模型名称</span><input v-model="evaluationModel.name" class="input" required :disabled="busy||modelTesting||!saved" /></label>
      <label class="field"><span>API 地址</span><input v-model="evaluationModel.endpoint" class="input" type="url" placeholder="https://api.deepseek.com/responses" required :disabled="busy||modelTesting||!saved" /></label>
    </div>
    <div class="field">
      <span>API Key <small>{{platform.settings?.model.hasApiKey?'已保存，留空保留':'尚未配置'}}</small></span>
      <div class="input-with-action">
        <input v-model="evaluationModel.apiKey" aria-label="评测模型 API Key" :type="reveal.evalModel ? 'text' : 'password'" autocomplete="new-password" :placeholder="platform.settings?.model.hasApiKey ? '输入新密钥可替换当前密钥' : '填写模型服务 API Key'" :disabled="busy||modelTesting||!saved" />
        <button type="button" class="icon-button" :aria-label="reveal.evalModel ? '隐藏密钥' : '显示密钥'" @click="reveal.evalModel = !reveal.evalModel"><EyeOff v-if="reveal.evalModel" :size="18" /><Eye v-else :size="18" /></button>
      </div>
    </div>
    <div class="model-actions">
      <button class="button primary" :disabled="busy||modelTesting||!saved||!modelDirty"><LoaderCircle v-if="busy" class="spin" :size="16" /><Save v-else :size="16" />保存</button>
      <button type="button" class="button secondary" :disabled="busy||modelTesting||!saved||modelDirty" :title="modelDirty?'请先保存修改':'验证图片识别与工具调用'" @click="testModel()"><LoaderCircle v-if="modelTesting" class="spin" :size="16" />{{modelTesting?'测试中…':'测试图片与工具'}}</button>
    </div>
  </template>
</form>
<section v-if="tab==='prompts'" class="panel settings-panel"><label class="field"><span>场景</span><BaseSelect v-model="scenario" :options="Object.entries(activeScenarios).map(([key, label]) => ({ value: key, label: (label) }))" /></label><label class="field"><span>委托提示词</span><textarea v-model="form.prompts[scenario]" class="input code-editor" rows="18" /></label><p class="text-muted">与资料、范围及补充要求组合为一段完整消息，复用 Kooboo 已有的 skill、reference 和 tools。</p></section>
<template v-if="tab==='api'">
  <section class="panel settings-panel"><div class="section-heading"><h2>报告读取</h2><button class="icon-button" aria-label="复制读取示例" @click="copy(apiExample)"><Copy :size="17" /></button></div><pre class="resource-description">{{apiExample}}</pre><label class="field"><span>报告读取令牌</span><div class="input-with-action"><input :value="platform.settings?.credentials.readToken" :type="reveal.readToken ? 'text' : 'password'" readonly /><button type="button" class="icon-button" :aria-label="reveal.readToken ? '隐藏报告令牌' : '显示报告令牌'" @click="reveal.readToken = !reveal.readToken"><EyeOff v-if="reveal.readToken" :size="17" /><Eye v-else :size="17" /></button><button type="button" class="icon-button" aria-label="复制报告令牌" @click="copy(platform.settings?.credentials.readToken||'')"><Copy :size="17" /></button></div></label><p>待跟进任务：<code>GET /api/v1/automation/tasks?status=pending</code></p><p>报告详情：<code>GET /api/v1/automation/reports/:id</code></p><p>证据文件：<code>GET /api/v1/automation/reports/:id/artifacts/:file</code></p><p class="text-muted">按 externalSource + externalId 关联多个生成站和多轮评测。报告尚未生成时保留状态，report 为 null。读取令牌没有创建或跟进权限。</p></section>
  <section class="panel settings-panel">
    <div class="section-heading"><h2>外部 Admin 资源导入</h2><button class="icon-button" aria-label="复制导入示例" @click="copy(importExample)"><Copy :size="17" /></button></div>
    <pre class="resource-description">{{importRequestExample}}</pre>
    <label class="field"><span>资源导入令牌</span><div class="input-with-action"><input :value="platform.settings?.credentials.ingestToken" :type="reveal.ingestToken ? 'text' : 'password'" readonly /><button type="button" class="icon-button" :aria-label="reveal.ingestToken ? '隐藏导入令牌' : '显示导入令牌'" @click="reveal.ingestToken = !reveal.ingestToken"><EyeOff v-if="reveal.ingestToken" :size="17" /><Eye v-else :size="17" /></button><button type="button" class="icon-button" aria-label="复制导入令牌" @click="copy(platform.settings?.credentials.ingestToken||'')"><Copy :size="17" /></button></div></label>
    <pre class="resource-description">{{importExample}}</pre>
    <div class="table-scroll"><table class="task-table"><thead><tr><th>可选字段</th><th>说明</th></tr></thead><tbody>
      <tr><td><code>siteName</code></td><td>站点名称。字母、数字或下划线，最多 63 个字符，保存为小写。</td></tr>
      <tr><td><code>subDomain</code></td><td>站点子域名。格式同站点名称，不能包含连字符（-）；仅指定名称或子域名时，另一项沿用它。</td></tr>
      <tr><td><code>rootDomain</code></td><td>建站根域名，不含协议、端口或路径。香港示例为 <code>-shawnchen-hk.kooboo.io</code>，也兼容省略前导 <code>-</code> 的写法。</td></tr>
      <tr><td><code>skipSourceTransfer</code></td><td>是否直接跳过原站克隆（布尔值，仅 <code>upgrade</code> 升级场景生效）。设为 <code>true</code> 时不抓取原站也不触发跨环境回退，直接用资料包建站；<strong>不传或设为 <code>false</code> 时</strong>，优先在当前环境及回退环境链（如 <code>DE → HK → XM</code>）尝试克隆，当链上所有环境均克隆失败（0 页）且附带资料包（<code>files</code> 非空）时，<strong>默认自动触发兜底</strong>（跳过原站克隆并改用资料包继续生成）。</td></tr>
      <tr><td><code>fallbackToMaterialsOnCloneFailure</code></td><td>所有环境克隆均返回 0 页时是否自动改用资料包继续生成（布尔值，仅 <code>upgrade</code> 场景且有附件时生效）。<strong>不传时只要 <code>files</code> 非空即默认开启（<code>true</code>）</strong>；仅在显式传 <code>false</code> 时关闭自动兜底并在全链克隆失败后停机止损。</td></tr>
    </tbody></table></div>
    <p class="text-muted">未指定时请省略字段，不传空字符串。根域名依次取创建任务时的选择、资源导入值、环境默认值；实际建站时检查所选环境是否支持。</p>
    <p class="text-muted">导入仅保存资源。资源详情和版本历史显示保存的输入值，可核对根域名是否带前导 <code>-</code>；任务“输入与配置 → 建站配置”显示实际采用的值。</p>
    <p class="text-muted">相同外部来源与记录标识更新输入版本，已入队任务保留原版本。首版 API 位于本机；其他机器访问需后续配置网络部署。</p>
  </section>
</template>
<div v-if="isAutomationFormTab && (settingsDirty || busy)" class="settings-sticky-bar" role="region" aria-label="未保存设置操作栏">
  <span class="sticky-dirty-state"><i />有未保存的设置修改（快捷键 ⌘S / Ctrl+S）</span>
  <div class="toolbar-actions">
    <button type="button" class="button secondary" :disabled="busy" @click="discardFormChanges()">放弃修改</button>
    <button type="button" class="button primary" :disabled="busy||!settingsDirty" @click="save"><LoaderCircle v-if="busy" class="spin" :size="16" /><Save v-else :size="16" />保存设置</button>
  </div>
</div>
</template>

<style scoped>
.settings-header-actions{display:flex;align-items:center;flex-wrap:wrap;gap:10px}
.settings-stack{display:flex;flex-direction:column;gap:20px;}
.settings-stack>h2,.settings-stack>.text-muted{margin:0;}
.model-actions{display:flex;flex-wrap:wrap;align-items:center;gap:12px;}
.agy-status-box,.agy-auth-card{border:1px solid #e4eaf3;border-radius:12px;padding:16px 18px;background:#fafbfe}
.agy-status-header{display:flex;align-items:flex-start;justify-content:space-between;flex-wrap:wrap;gap:12px}
.agy-status-badges{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px}
.agy-path-note{margin:10px 0 0}
.harness-sop-bar{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;margin-bottom:8px}
.harness-sop-actions{display:flex;align-items:center;gap:12px}
.settings-sticky-bar{position:sticky;bottom:16px;z-index:15;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px;margin-top:18px;background:#fff;border:1px solid #dbe3f0;border-radius:14px;padding:13px 18px;box-shadow:0 10px 28px #18213114}
.sticky-dirty-state{display:inline-flex;align-items:center;gap:8px;font-size:13px;color:#36455e;font-weight:500}
.sticky-dirty-state i{width:7px;height:7px;border-radius:50%;background:var(--orange)}
.opt-policy-card{border:1px solid #e4eaf3;border-radius:10px;padding:14px 16px;background:#fafbfe;margin:14px 0 16px;display:flex;flex-direction:column;gap:10px}
.opt-policy-card .check-label{font-weight:600}
.opt-policy-card p{margin:0;line-height:1.55}
.opt-regen-field{max-width:280px}
.opt-regen-field .input{background:#fff;border:1px solid #d7dfec}
</style>
