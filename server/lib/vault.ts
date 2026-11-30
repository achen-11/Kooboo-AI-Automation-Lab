import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync, renameSync } from 'node:fs';
import { resolve } from 'node:path';
import type { PublicSettings, RuntimeSettings } from '../../shared/types.js';
import { settingsSchema } from './validation.js';
import { Conflict } from './store.js';
import type { KoobooConnectionInput } from '../../shared/kooboo-auth.js';
import { defaultAgySettings, defaultAutomationSettings, defaultDeliveryPolicy, defaultFollowupSettings, defaultOptimizationPolicy, type AgyEffort, type AutomationSettings } from '../../shared/automation.js';
import { defaultUpdateRepository, type UpdateSource } from '../../shared/update.js';
import { builtInHarnessSop, resolveHarnessSop } from '../automation/harness.js';
import type { HarnessSopKey } from '../../shared/harness.js';
import { resolveDeliveryDefaults } from './delivery-config.js';

export class Vault {
  private key: Buffer;
  private file: string;
  private current: RuntimeSettings;
  readonly credentials: PublicSettings['credentials'];
  constructor(readonly directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const keyFile = resolve(directory, 'master.key');
    if (!existsSync(keyFile)) writeFileSync(keyFile, randomBytes(32), { mode: 0o600, flag: 'wx' });
    this.key = readFileSync(keyFile);
    this.file = resolve(directory, 'settings.enc');
    this.current = { execution: { timeoutSeconds: 300, captureAttempts: 2 }, threshold: 80, paused: false, model: { endpoint: '', name: '', apiKey: '' }, environments: [] };
    this.credentials = { ingestToken: randomUUID() + randomUUID(), readToken: randomUUID() + randomUUID() };
    if (existsSync(this.file)) {
      const packed = readFileSync(this.file);
      const decipher = createDecipheriv('aes-256-gcm', this.key, packed.subarray(0, 12));
      decipher.setAuthTag(packed.subarray(12, 28));
      const saved = JSON.parse(Buffer.concat([decipher.update(packed.subarray(28)), decipher.final()]).toString());
      this.current = { ...saved.settings, execution: saved.settings.execution || { timeoutSeconds: 300, captureAttempts: 2 } };
      this.credentials = saved.credentials;
    } else this.persist();
    chmodSync(keyFile, 0o600);
  }
  private persist(): void {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const content = Buffer.concat([cipher.update(JSON.stringify({ settings: this.current, credentials: this.credentials })), cipher.final()]);
    const temporary = `${this.file}.${randomUUID()}.tmp`;
    writeFileSync(temporary, Buffer.concat([iv, cipher.getAuthTag(), content]), { mode: 0o600 });
    renameSync(temporary, this.file);
  }
  private refresh(): void {
    const packed = readFileSync(this.file);
    const decipher = createDecipheriv('aes-256-gcm', this.key, packed.subarray(0, 12));
    decipher.setAuthTag(packed.subarray(12, 28));
    this.current = JSON.parse(Buffer.concat([decipher.update(packed.subarray(28)), decipher.final()]).toString()).settings;
  }
  get(): RuntimeSettings { this.refresh(); return structuredClone({ ...this.current, execution: this.current.execution || { timeoutSeconds: 300, captureAttempts: 2 } }); }
  public(): PublicSettings {
    this.refresh();
    const { model, environments, updateSource: _updateSource, deliveryDefaults: _deliveryDefaults, agyAuth, ...rest } = this.current;
    const defaults = resolveDeliveryDefaults(this.current);
    const reusable = !defaults.token ? environments.find(env => Boolean(env.delivery?.token)) : undefined;
    return {
      ...rest,
      execution: this.current.execution || { timeoutSeconds: 300, captureAttempts: 2 },
      deliveryDefaults: {
        endpoint: defaults.endpoint,
        savedEndpoint: defaults.savedEndpoint,
        hasToken: Boolean(defaults.token),
        hasSavedToken: defaults.hasSavedToken,
        tokenFromEnv: defaults.tokenFromEnv,
        endpointFromEnv: defaults.endpointFromEnv,
        ...(reusable ? { reusableEnvironmentId: reusable.id, reusableEnvironmentName: reusable.name || reusable.origin } : {}),
      },
      agyAuth: { hasGeminiApiKey: Boolean(agyAuth?.geminiApiKey) },
      model: { endpoint: model.endpoint, name: model.name, hasApiKey: Boolean(model.apiKey) },
      environments: environments.map(({ token, delivery, ...env }) => ({
        ...env,
        hasToken: Boolean(token),
        ...(delivery ? {
          delivery: (({ token: ownToken, targetEnvironmentId: _legacyTarget, ...policy }) => ({
            ...policy,
            verifyWithAi: policy.verifyWithAi ?? true,
            hasToken: Boolean(ownToken || defaults.token),
            hasCustomToken: Boolean(ownToken),
            effectiveEndpoint: policy.endpoint?.trim() || defaults.endpoint,
          }))(delivery),
        } : {}),
      })),
      credentials: this.credentials,
    };
  }
  importInitial(settings: unknown, credentials: PublicSettings['credentials']): void {
    const input = settingsSchema.parse(settings);
    if (!credentials || ![credentials.ingestToken, credentials.readToken].every(token => typeof token === 'string' && token.length >= 32 && token.length < 201)) throw new Error('迁移令牌不合法');
    if (this.current.model.endpoint || this.current.environments.length) throw new Error('目标已有配置，不能覆盖');
    const { deliveryDefaults: importedDefaults, agyAuth: importedAgyAuth, ...restInput } = input;
    this.current = {
      ...restInput,
      ...(importedDefaults ? { deliveryDefaults: { endpoint: importedDefaults.endpoint.trim(), token: importedDefaults.token || '' } } : {}),
      ...(importedAgyAuth ? { agyAuth: { geminiApiKey: importedAgyAuth.geminiApiKey || '' } } : {}),
      model: { endpoint: input.model.endpoint, name: input.model.name, apiKey: input.model.apiKey || '' },
      environments: input.environments.map(env => ({ id: env.id, name: env.name, origin: env.origin, apiOrigin: env.apiOrigin, token: env.token || '',defaultRootDomain:env.defaultRootDomain,...(env.cloneFallbackEnvironmentId?{cloneFallbackEnvironmentId:env.cloneFallbackEnvironmentId}:{}),...(env.delivery?{delivery:{...env.delivery,verifyWithAi:env.delivery.verifyWithAi??true,token:env.delivery.token||''}}:{}) })),
    };
    Object.assign(this.credentials, credentials);
    this.persist();
  }
  update(raw: unknown): PublicSettings {
    const input = settingsSchema.parse(raw);
    this.refresh();
    const deliveryDefaults = input.deliveryDefaults
      ? {
          endpoint: input.deliveryDefaults.endpoint.trim(),
          token: input.deliveryDefaults.clearToken ? '' : input.deliveryDefaults.token || this.current.deliveryDefaults?.token || '',
        }
      : this.current.deliveryDefaults;
    const agyAuth = input.agyAuth
      ? {
          geminiApiKey: input.agyAuth.clearGeminiApiKey ? '' : input.agyAuth.geminiApiKey || this.current.agyAuth?.geminiApiKey || '',
        }
      : this.current.agyAuth;
    this.current = {
      automation: this.current.automation,
      updateSource: this.current.updateSource,
      ...(deliveryDefaults ? { deliveryDefaults } : {}),
      ...(agyAuth ? { agyAuth } : {}),
      threshold: input.threshold, paused: input.paused, execution: input.execution,
      model: { endpoint: input.model.endpoint.replace(/\/$/, ''), name: input.model.name, apiKey: input.model.clearKey ? '' : input.model.apiKey || this.current.model.apiKey },
      environments: input.environments.map((env) => {
        const prev = this.current.environments.find(old => old.id === env.id);
        const nextFallback = env.cloneFallbackEnvironmentId === undefined
          ? prev?.cloneFallbackEnvironmentId
          : (env.cloneFallbackEnvironmentId || undefined);
        return {
          id: env.id, name: env.name, origin: env.origin, apiOrigin: env.apiOrigin,
          defaultRootDomain: env.defaultRootDomain ?? prev?.defaultRootDomain,
          ...(nextFallback ? { cloneFallbackEnvironmentId: nextFallback } : {}),
          ...(env.delivery?{delivery:{enabled:env.delivery.enabled,endpoint:env.delivery.endpoint.trim(),auto:env.delivery.auto,requirePassed:env.delivery.requirePassed,verifyWithAi:env.delivery.verifyWithAi??prev?.delivery?.verifyWithAi??true,timeoutSeconds:env.delivery.timeoutSeconds,token:env.delivery.clearToken?'':env.delivery.token||prev?.delivery?.token||''}}:(prev?.delivery?{delivery:prev.delivery}:{})),
          token: env.clearToken ? '' : env.token || prev?.token || '',
        };
      }),
    };
    this.persist();
    return this.public();
  }
  adoptDeliveryDefaultToken(sourceEnvironmentId: string): PublicSettings {
    this.refresh();
    const source = this.current.environments.find(item => item.id === sourceEnvironmentId);
    if (!source?.delivery?.token) throw new Conflict('所选环境未保存独立的迁移服务令牌');
    const sourceEndpoint = source.delivery.endpoint?.trim() || '';
    const nextEndpoint = this.current.deliveryDefaults?.endpoint?.trim()
      || (sourceEndpoint && sourceEndpoint !== defaultDeliveryPolicy.endpoint ? sourceEndpoint : '');
    this.current.deliveryDefaults = {
      endpoint: nextEndpoint,
      token: source.delivery.token,
    };
    this.persist();
    return this.public();
  }
  connectEnvironment(connection: KoobooConnectionInput, token: string, expected: RuntimeSettings['environments'][number] | undefined): PublicSettings['environments'][number] {
    this.refresh();
    const previous = this.current.environments.find(env => env.id === connection.id);
    const identity = (env: typeof previous) => env && [env.id, env.name, env.origin, env.apiOrigin, env.token];
    if (JSON.stringify(identity(previous)) !== JSON.stringify(identity(expected))) throw new Conflict('登录期间连接配置已变更，请重新登录');
    const connected = { ...previous, ...connection, token };
    const environments = previous ? this.current.environments.map(env => env.id === connection.id ? connected : env) : [...this.current.environments, connected];
    settingsSchema.parse({ ...this.current, environments });
    this.current = { ...this.current, environments };
    this.persist();
    return this.public().environments.find(env => env.id === connection.id)!;
  }
  setEnvironmentDeliveryAuto(environmentId: string, auto: boolean): PublicSettings {
    this.refresh();
    const env = this.current.environments.find(item => item.id === environmentId);
    if (!env) throw new Conflict('环境不存在，请先保存');
    if (!env.delivery?.enabled) throw new Conflict('当前环境未启用跨环境交付');
    env.delivery.auto = auto;
    this.persist();
    return this.public();
  }
  rawAutomation(): AutomationSettings | undefined {
    const saved = this.get().automation;
    return saved ? structuredClone(saved) : undefined;
  }
  automation(): AutomationSettings {
    const saved = this.get().automation;
    const followup = { ...defaultFollowupSettings, ...saved?.followup };
    followup.sop = resolveHarnessSop('followup.sop', saved?.followup?.sop).value;
    const optimization = { ...defaultOptimizationPolicy, ...saved?.optimization };
    optimization.sop = resolveHarnessSop('optimization.sop', saved?.optimization?.sop).value;
    const completeness = { ...defaultAutomationSettings.completeness!, ...saved?.completeness };
    completeness.sop = resolveHarnessSop('completeness.sop', saved?.completeness?.sop).value;
    const rawEndpoint = saved?.evaluationEndpoint?.trim() || '';
    const runtimeEndpoint = this.current.model.endpoint?.trim() || '';
    const normalizedRuntimeEndpoint = runtimeEndpoint
      ? runtimeEndpoint.replace(/\/chat\/completions\/?$/, '/responses')
      : '';
    const evaluationEndpoint = rawEndpoint
      ? rawEndpoint.replace(/\/chat\/completions\/?$/, '/responses')
      : normalizedRuntimeEndpoint || defaultAutomationSettings.evaluationEndpoint;
    const evaluationModel = saved?.evaluationModel?.trim() || defaultAutomationSettings.evaluationModel;
    const evaluationBackend = saved?.evaluationBackend === 'agy' ? 'agy' : 'codex';
    const rawEffort = saved?.agy?.effort || '';
    const effort: AgyEffort = (['', 'low', 'medium', 'high', 'xhigh', 'max'] as const).includes(rawEffort as AgyEffort) ? (rawEffort as AgyEffort) : '';
    const agy = {
      ...defaultAgySettings,
      ...saved?.agy,
      authMode: saved?.agy?.authMode === 'gemini-api-key' ? ('gemini-api-key' as const) : ('oauth' as const),
      model: saved?.agy?.model?.trim() || defaultAgySettings.model,
      effort,
      baseUrl: saved?.agy?.baseUrl?.trim() || '',
      binaryPath: saved?.agy?.binaryPath?.trim() || '',
    };
    return structuredClone({
      ...defaultAutomationSettings,
      ...saved,
      evaluationBackend,
      evaluationEndpoint,
      evaluationModel,
      agy,
      completeness,
      optimization,
      followup,
      prompts: { ...defaultAutomationSettings.prompts, ...saved?.prompts },
    });
  }
  resetHarnessSop(key: Exclude<HarnessSopKey, 'delivery.sop'> | 'all'): AutomationSettings {
    this.refresh();
    const current = this.automation();
    if (key === 'all' || key === 'followup.sop') current.followup.sop = builtInHarnessSop('followup.sop');
    if (key === 'all' || key === 'optimization.sop') current.optimization!.sop = builtInHarnessSop('optimization.sop');
    if (key === 'all' || key === 'completeness.sop') current.completeness!.sop = builtInHarnessSop('completeness.sop');
    return this.updateAutomation(current);
  }
  updateSource(): UpdateSource { return structuredClone(this.get().updateSource || { repository: defaultUpdateRepository, token: '' }); }
  setUpdateSource(input: UpdateSource & { clearToken: boolean }) {
    this.refresh();
    const old = this.current.updateSource;
    this.current.updateSource = { repository: input.repository, token: input.clearToken ? '' : input.token || (old?.repository === input.repository ? old.token : '') };
    this.persist();
  }
  updateAutomation(input: AutomationSettings): AutomationSettings {
    this.refresh();
    this.current.automation = structuredClone(input);
    this.persist();
    return this.automation();
  }
}
