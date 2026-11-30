import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import type { Thread, ThreadEvent, ThreadItem, ThreadOptions, TurnOptions, Usage } from '@openai/codex-sdk';

type AgyTurnResult = Awaited<ReturnType<Thread['run']>>;
import { resolveEvaluationModel, type AgyAuthMode, type AutomationTask } from '../../shared/automation.js';
import type { Vault } from '../lib/vault.js';
import { resolveAgyBinary } from './agy-runtime.js';

export type AgyInputBlock = { type: 'text'; text: string } | { type: 'local_image'; path: string };
export type AgyPromptInput = string | AgyInputBlock[];

export interface AgyClientOverride {
  authMode?: AgyAuthMode;
  model?: string;
  effort?: string;
  binaryPath?: string;
  baseUrl?: string;
}

export function geminiBaseUrl(endpoint: string): string {
  const url = new URL(endpoint);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Gemini API 地址必须是无凭据、无查询参数的 HTTP(S) 地址');
  }
  return url.toString().replace(/\/$/, '');
}

export function normalizeAgyUsage(raw: Record<string, unknown> | null | undefined): Usage {
  const r = (raw || {}) as Record<string, unknown>;
  const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0);
  const nonCachedInput = num(r.input_tokens);
  const cacheRead = num(r.cache_read_tokens);
  const output = num(r.output_tokens);
  const thinking = num(r.thinking_tokens);
  return {
    input_tokens: nonCachedInput + cacheRead,
    cached_input_tokens: cacheRead,
    cache_write_input_tokens: 0,
    output_tokens: output,
    reasoning_output_tokens: thinking,
  };
}

export function buildAgySessionSettings(input: {
  authMode: AgyAuthMode;
  sandboxMode?: string;
  networkAccessEnabled?: boolean;
}): Record<string, unknown> {
  const readOnlyNoNet = input.sandboxMode === 'read-only' && !input.networkAccessEnabled;
  const settings: Record<string, unknown> = {
    disableSlashCommands: true,
    artifactReviewPolicy: 'always-proceed',
  };
  if (input.authMode === 'gemini-api-key') {
    settings.modelProvider = 'gemini';
  }
  if (readOnlyNoNet) {
    settings.toolPermission = 'request-review';
    settings.permissions = {
      allow: ['read_file(*)'],
      deny: ['write_file(*)', 'command(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)'],
    };
  } else {
    settings.toolPermission = 'always-proceed';
    settings.permissions = {
      deny: ['read_url(*)', 'execute_url(*)', 'mcp(*)'],
    };
  }
  return settings;
}

function isInsideDir(baseDir: string, targetPath: string): boolean {
  const rel = relative(resolve(baseDir), resolve(targetPath));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export function formatAgyTurnPrompt(
  input: AgyPromptInput,
  workingDirectory: string,
): { promptText: string; imagePaths: string[]; addDirs: string[] } {
  if (typeof input === 'string') {
    return { promptText: input, imagePaths: [], addDirs: [] };
  }
  const textParts: string[] = [];
  const imagePaths: string[] = [];
  for (const block of input) {
    if (block.type === 'text') textParts.push(block.text);
    else if (block.type === 'local_image' && block.path) imagePaths.push(resolve(block.path));
  }
  const uniqueImages = [...new Set(imagePaths)];
  const addDirs: string[] = [];
  const seenDirs = new Set<string>();
  const normalizedCwd = resolve(workingDirectory);
  for (const imgPath of uniqueImages) {
    const parent = dirname(imgPath);
    if (!isInsideDir(normalizedCwd, imgPath) && !seenDirs.has(parent)) {
      seenDirs.add(parent);
      addDirs.push(parent);
    }
  }
  let promptText = textParts.join('\n\n');
  if (uniqueImages.length) {
    const listing = uniqueImages.map((imgPath, idx) => `${idx + 1}. ${imgPath}`).join('\n');
    promptText += `\n\n【宿主附带真实截图文件清单（请务必逐一调用 read_file 查看像素内容后再作答）】\n${listing}\n说明：当前无头模式通过本地文件提供上述截图；请调用 read_file 工具逐张读取这些图片路径以完成真实视觉核验，不得跳过看图直接猜测或编造。`;
  }
  return { promptText, imagePaths: uniqueImages, addDirs };
}

function sanitizeSecretText(text: string, secrets: string[]): string {
  let cleaned = text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '');
  for (const secret of secrets) {
    if (secret) cleaned = cleaned.replaceAll(secret, '[已隐藏]');
  }
  return cleaned
    .replace(/Bearer\s+[^\s"',;]+/gi, 'Bearer [已隐藏]')
    .replace(/(x-goog-api-key['":\s]+)[^\s"',;}]+/gi, '$1[已隐藏]')
    .trim();
}

function killProcessTree(pid: number): void {
  if (!Number.isSafeInteger(pid) || pid <= 1) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } catch { /* ignore */ }
    return;
  }
  try { process.kill(pid, 'SIGTERM'); } catch { /* ignore */ }
  const timer = setTimeout(() => {
    try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
  }, 2000);
  timer.unref?.();
}

export function agyClient(
  vault: Vault,
  directory: string,
  extra: Record<string, string> = {},
  model?: AutomationTask['model'] | null,
  pidFile?: string,
  override?: AgyClientOverride,
) {
  const settings = vault.automation();
  const runtime = vault.get();
  const resolvedModel = resolveEvaluationModel(settings, runtime.model.endpoint, model);
  const authMode: AgyAuthMode = override?.authMode ?? resolvedModel.authMode ?? settings.agy?.authMode ?? 'oauth';
  const defaultModel = override?.model?.trim() || resolvedModel.name;
  const defaultEffort = override?.effort ?? resolvedModel.effort ?? settings.agy?.effort ?? '';
  const binaryResolution = resolveAgyBinary(directory, override?.binaryPath ?? settings.agy?.binaryPath);
  if (binaryResolution.source === 'missing') {
    throw new Error('未找到 agy CLI 可执行文件，请在“系统设置 → 评测模型”点击一键安装 agy 或配置路径');
  }
  const binaryPath = binaryResolution.binaryPath;

  const sessionsDir = resolve(directory, 'agy-runtime', 'sessions');
  mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });

  const createThread = (initialId: string | null, options: ThreadOptions = {}): Pick<Thread, 'id' | 'runStreamed' | 'run'> => {
    let threadId: string | null = initialId;
    const workingDirectory = resolve(options.workingDirectory || directory);
    mkdirSync(workingDirectory, { recursive: true, mode: 0o700 });

    const runStreamed = async (
      input: AgyPromptInput,
      turnOptions: TurnOptions = {},
    ): Promise<{ events: AsyncGenerator<ThreadEvent> }> => {
      const turnId = randomUUID();
      const settingsFile = resolve(sessionsDir, `settings-${turnId}.json`);
      const schemaFile = turnOptions.outputSchema !== undefined ? resolve(sessionsDir, `schema-${turnId}.json`) : '';
      const sessionSettings = buildAgySessionSettings({
        authMode,
        sandboxMode: options.sandboxMode,
        networkAccessEnabled: options.networkAccessEnabled,
      });
      writeFileSync(settingsFile, JSON.stringify(sessionSettings, null, 2), { mode: 0o600 });
      if (schemaFile) {
        writeFileSync(schemaFile, JSON.stringify(turnOptions.outputSchema), { mode: 0o600 });
      }

      const { promptText, addDirs } = formatAgyTurnPrompt(input, workingDirectory);
      const selectedModel = (options.model?.trim() || defaultModel).trim();
      const selectedEffort = (options.modelReasoningEffort || defaultEffort || '').trim();
      const validEffort = ['low', 'medium', 'high', 'xhigh', 'max'].includes(selectedEffort) ? selectedEffort : '';

      const args = [
        '--input-format', 'stream-json',
        '--output-format', 'stream-json',
        '--settings', settingsFile,
        '--disable-slash-commands',
        '--print-timeout', '0s',
        '--model', selectedModel,
      ];
      if (validEffort) args.push('--effort', validEffort);
      if (threadId) args.push('--conversation', threadId);
      if (schemaFile) args.push('--json-schema', schemaFile);
      for (const dir of addDirs) args.push('--add-dir', dir);

      const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
      delete env.AUTOMATION_RESPONSES_URL;
      delete env.EVALUATOR_MODEL_KEY;
      delete env.AUTOMATION_GEMINI_BASE_URL;
      delete env.AUTOMATION_GEMINI_KEY;

      const secretValues: string[] = [];
      if (authMode === 'oauth') {
        delete env.GEMINI_API_KEY;
        delete env.GOOGLE_GEMINI_BASE_URL;
      } else {
        const apiKey = extra.AUTOMATION_GEMINI_KEY || vault.get().agyAuth?.geminiApiKey || '';
        if (!apiKey.trim()) {
          rmSync(settingsFile, { force: true });
          if (schemaFile) rmSync(schemaFile, { force: true });
          throw new Error('已选择 Gemini API Key 认证模式，但尚未配置 Gemini API Key');
        }
        secretValues.push(apiKey);
        env.GEMINI_API_KEY = apiKey;

        const rawBase =
          extra.AUTOMATION_GEMINI_BASE_URL ||
          override?.baseUrl?.trim() ||
          (model?.endpoint && model.endpoint !== 'agy://oauth' ? model.endpoint : '') ||
          settings.agy?.baseUrl?.trim() ||
          '';
        if (rawBase && rawBase !== 'https://generativelanguage.googleapis.com') {
          env.GOOGLE_GEMINI_BASE_URL = geminiBaseUrl(rawBase);
        } else {
          delete env.GOOGLE_GEMINI_BASE_URL;
        }
      }

      const child = spawn(binaryPath, args, {
        cwd: workingDirectory,
        env,
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      if (pidFile && child.pid) {
        mkdirSync(dirname(pidFile), { recursive: true, mode: 0o700 });
        writeFileSync(pidFile, `${child.pid}\n`, { mode: 0o600 });
      }

      const onAbort = () => {
        if (child.pid) killProcessTree(child.pid);
      };
      if (turnOptions.signal) {
        if (turnOptions.signal.aborted) onAbort();
        else turnOptions.signal.addEventListener('abort', onAbort, { once: true });
      }

      let stderr = '';
      child.stderr?.on('data', (chunk: Buffer | string) => {
        if (stderr.length < 16384) stderr += chunk.toString();
      });

      const queue: ThreadEvent[] = [];
      let waiter: (() => void) | null = null;
      let done = false;
      let spawnError: Error | null = null;
      let exitCode: number | null = null;
      let sawResult = false;
      let emittedThreadStarted = Boolean(threadId);
      let stepSeq = 0;

      const wake = () => {
        if (waiter) {
          const fn = waiter;
          waiter = null;
          fn();
        }
      };

      const push = (event: ThreadEvent) => {
        queue.push(event);
        wake();
      };

      let lineBuf = '';
      const handleLine = (rawLine: string) => {
        const line = rawLine.trim();
        if (!line) return;
        let parsed: any;
        try {
          parsed = JSON.parse(line);
        } catch {
          return;
        }

        if (parsed.event === 'init') {
          const convId = typeof parsed.conversation_id === 'string' ? parsed.conversation_id : '';
          if (convId) {
            threadId = convId;
            if (!emittedThreadStarted) {
              emittedThreadStarted = true;
              push({ type: 'thread.started', thread_id: convId });
            }
          }
          return;
        }

        if (parsed.event === 'step_update' && parsed.step_update) {
          const step = parsed.step_update;
          if (step.step_type === 'tool' && step.state === 'DONE') {
            const toolName = String(step.tool_name || step.tool_info?.name || '');
            const info = step.tool_info || {};
            const failed = Boolean(info.error);
            const itemId = `agy-step-${step.step_index ?? ++stepSeq}`;
            if (toolName === 'run_command') {
              const command = String(info.parameters?.CommandLine ?? info.parameters?.command ?? '');
              const output = String(info.output ?? info.error?.message ?? '');
              const item: ThreadItem = {
                id: itemId,
                type: 'command_execution',
                command,
                aggregated_output: output,
                status: failed ? 'failed' : 'completed',
              };
              push({ type: 'item.completed', item });
            } else if (toolName && toolName !== 'update_steps' && toolName !== 'update_focus') {
              const item: ThreadItem = {
                id: itemId,
                type: 'mcp_tool_call',
                server: 'agy',
                tool: toolName,
                arguments: info.parameters ?? {},
                ...(failed
                  ? { error: { message: String(info.error?.message || 'Tool failed') } }
                  : info.output !== undefined
                    ? { result: { content: [], structured_content: info.output } }
                    : {}),
                status: failed ? 'failed' : 'completed',
              };
              push({ type: 'item.completed', item });
            }
          }
          return;
        }

        if (parsed.event === 'result' && parsed.result) {
          sawResult = true;
          const res = parsed.result;
          if (!threadId && typeof res.conversation_id === 'string' && res.conversation_id) {
            const convId: string = res.conversation_id;
            threadId = convId;
            if (!emittedThreadStarted) {
              emittedThreadStarted = true;
              push({ type: 'thread.started', thread_id: convId });
            }
          }
          if (res.status !== 'SUCCESS') {
            const rawErr = String(res.error || stderr || `agy 执行失败（${res.status || 'ERROR'}）`);
            push({ type: 'turn.failed', error: { message: sanitizeSecretText(rawErr, secretValues) } });
            return;
          }
          const finalText =
            turnOptions.outputSchema !== undefined && res.structured_output !== undefined
              ? JSON.stringify(res.structured_output)
              : String(res.response ?? '');
          push({
            type: 'item.completed',
            item: { id: `agy-msg-${++stepSeq}`, type: 'agent_message', text: finalText },
          });
          push({
            type: 'turn.completed',
            usage: normalizeAgyUsage(res.usage),
          });
        }
      };

      child.stdout?.on('data', (chunk: Buffer | string) => {
        lineBuf += chunk.toString();
        let idx: number;
        while ((idx = lineBuf.indexOf('\n')) !== -1) {
          const line = lineBuf.slice(0, idx);
          lineBuf = lineBuf.slice(idx + 1);
          handleLine(line);
        }
      });

      child.on('error', (error: Error) => {
        spawnError = error;
        done = true;
        wake();
      });

      child.on('close', (code) => {
        if (lineBuf.trim()) {
          handleLine(lineBuf);
          lineBuf = '';
        }
        exitCode = code;
        done = true;
        wake();
      });

      try {
        const line = `${JSON.stringify({ event: 'user', message: { content: promptText } })}\n`;
        child.stdin?.write(line);
        child.stdin?.end();
      } catch { /* close handler will surface error */ }

      const events = (async function* (): AsyncGenerator<ThreadEvent> {
        try {
          while (true) {
            while (queue.length) {
              yield queue.shift()!;
            }
            if (done) break;
            await new Promise<void>((resolveWait) => {
              waiter = resolveWait;
            });
          }
          const err = spawnError as Error | null;
          if (err) {
            yield { type: 'error', message: sanitizeSecretText(err.message, secretValues) };
          } else if (!sawResult) {
            if (turnOptions.signal?.aborted) {
              yield { type: 'error', message: '本轮执行已取消' };
            } else {
              const detail = sanitizeSecretText(stderr || `agy 进程异常退出（code=${exitCode ?? 'unknown'}）`, secretValues);
              yield { type: 'error', message: detail || 'agy 进程未返回结果' };
            }
          }
        } finally {
          turnOptions.signal?.removeEventListener('abort', onAbort);
          if (!done && child.pid) killProcessTree(child.pid);
          rmSync(settingsFile, { force: true });
          if (schemaFile) rmSync(schemaFile, { force: true });
        }
      })();

      return { events };
    };

    const run = async (input: AgyPromptInput, turnOptions: TurnOptions = {}): Promise<AgyTurnResult> => {
      const stream = await runStreamed(input, turnOptions);
      const items: ThreadItem[] = [];
      let finalResponse = '';
      let usage: Usage | null = null;
      let failureMessage = '';
      for await (const event of stream.events) {
        if (event.type === 'item.completed') {
          items.push(event.item);
          if (event.item.type === 'agent_message') finalResponse = event.item.text;
        } else if (event.type === 'turn.completed') {
          usage = event.usage;
        } else if (event.type === 'turn.failed') {
          failureMessage = event.error.message;
        } else if (event.type === 'error') {
          failureMessage = event.message;
        }
      }
      if (failureMessage) throw new Error(failureMessage);
      return { items, finalResponse, usage };
    };

    return {
      get id() {
        return threadId;
      },
      runStreamed,
      run,
    };
  };

  return {
    startThread: (options: ThreadOptions = {}) => createThread(null, options),
    resumeThread: (id: string, options: ThreadOptions = {}) => createThread(id, options),
  };
}
