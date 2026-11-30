import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, resolve } from 'node:path';
import type { AgyRuntimeStatus } from '../../shared/types.js';
import type { Vault } from '../lib/vault.js';

export const CURATED_AGY_MODELS: Array<{ slug: string; label: string }> = [
  { slug: 'gemini-3.8-flash-medium', label: 'Gemini 3.8 Flash (Medium)' },
  { slug: 'gemini-3.8-flash-high', label: 'Gemini 3.8 Flash (High)' },
  { slug: 'gemini-3.8-flash-low', label: 'Gemini 3.8 Flash (Low)' },
  { slug: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
  { slug: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)' },
  { slug: 'gemini-4-argon-high', label: 'Gemini 4 Argon (High)' },
  { slug: 'gemini-4-carbon-medium', label: 'Gemini 4 Carbon (Medium)' },
  { slug: 'gemini-3.1-pro-high', label: 'Gemini 3.1 Pro (High)' },
];

export type AgyBinaryResolution =
  | { source: 'custom' | 'managed' | 'system'; binaryPath: string }
  | { source: 'missing'; binaryPath: '' };

function executableName(platform = process.platform): string {
  return platform === 'win32' ? 'agy.exe' : 'agy';
}

function isExecutableFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function managedAgyDir(dataDir: string): string {
  return resolve(dataDir, 'agy-runtime');
}

export function managedAgyBinDir(dataDir: string): string {
  return resolve(managedAgyDir(dataDir), 'bin');
}

export function resolveAgyBinary(
  dataDir: string,
  customPath?: string,
  options: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    homeDir?: string;
    exists?: (path: string) => boolean;
  } = {},
): AgyBinaryResolution {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const home = options.homeDir ?? homedir();
  const check = options.exists ?? isExecutableFile;
  const exe = executableName(platform);

  const trimmedCustom = customPath?.trim();
  if (trimmedCustom) {
    const resolved = resolve(trimmedCustom);
    if (check(resolved)) return { source: 'custom', binaryPath: resolved };
  }

  const managed = resolve(managedAgyBinDir(dataDir), exe);
  if (check(managed)) return { source: 'managed', binaryPath: managed };

  const pathDirs = (env.PATH || '').split(delimiter).filter(Boolean);
  const osDefaults = platform === 'win32'
    ? [env.LOCALAPPDATA ? resolve(env.LOCALAPPDATA, 'agy', 'bin') : ''].filter(Boolean)
    : [resolve(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'];

  const seen = new Set<string>();
  for (const dir of [...pathDirs, ...osDefaults]) {
    const candidate = resolve(dir, exe);
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (check(candidate)) return { source: 'system', binaryPath: candidate };
  }

  return { source: 'missing', binaryPath: '' };
}

export function parseAgyModelsOutput(stdout: string): Array<{ slug: string; label: string }> {
  const stripped = stdout
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\r[^\n]*\r/g, '\n')
    .replace(/\r/g, '\n');
  const seen = new Set<string>();
  const models: Array<{ slug: string; label: string }> = [];
  for (const rawLine of stripped.split('\n')) {
    const line = rawLine.trim();
    if (!line || /fetching available models/i.test(line)) continue;
    const match = /^([a-z0-9][a-z0-9._-]{1,80})(?:\t+| {2,})(.+)$/i.exec(line);
    if (!match) continue;
    const slug = match[1]!.trim();
    const label = match[2]!.trim();
    if (!slug || !label || seen.has(slug)) continue;
    seen.add(slug);
    models.push({ slug, label });
  }
  return models;
}

function sanitizeOutput(text: string): string {
  return text
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\r/g, '\n')
    .trim()
    .slice(0, 500);
}

export async function getAgyStatus(vault: Vault, dataDir: string): Promise<AgyRuntimeStatus> {
  const automation = vault.automation();
  const hasGeminiApiKey = Boolean(vault.get().agyAuth?.geminiApiKey);
  const resolved = resolveAgyBinary(dataDir, automation.agy?.binaryPath);
  const binDir = managedAgyBinDir(dataDir);

  if (resolved.source === 'missing') {
    return {
      installed: false,
      source: 'missing',
      binaryPath: '',
      version: '',
      oauthReady: false,
      oauthError: '未检测到 agy CLI，请点击“一键安装 agy”。',
      hasGeminiApiKey,
      models: CURATED_AGY_MODELS,
      platform: process.platform,
      managedBinDir: binDir,
    };
  }

  const versionRes = spawnSync(resolved.binaryPath, ['--version'], {
    encoding: 'utf8',
    timeout: 8000,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const version = versionRes.status === 0 ? sanitizeOutput(versionRes.stdout).split(/\s+/)[0] || '' : '';

  const oauthEnv: NodeJS.ProcessEnv = { ...process.env };
  delete oauthEnv.GEMINI_API_KEY;
  delete oauthEnv.GOOGLE_GEMINI_BASE_URL;
  const modelsRes = spawnSync(resolved.binaryPath, ['models'], {
    encoding: 'utf8',
    timeout: 12000,
    env: oauthEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  const parsedModels = modelsRes.status === 0 ? parseAgyModelsOutput(modelsRes.stdout || '') : [];
  const oauthReady = modelsRes.status === 0 && parsedModels.length > 0;
  const rawError = sanitizeOutput((modelsRes.stderr || '') + '\n' + (modelsRes.stdout || ''));
  const oauthError = oauthReady
    ? ''
    : modelsRes.error?.message
      ? `检测超时或执行失败：${modelsRes.error.message}`
      : /auth|login|sign|credential|oauth|token/i.test(rawError)
        ? '尚未完成 Google 账号 OAuth 登录，请点击“启动 Google 账号登录”。'
        : rawError || '未能通过 OAuth 拉取模型列表，请检查登录状态或网络代理。';

  return {
    installed: true,
    source: resolved.source,
    binaryPath: resolved.binaryPath,
    version,
    oauthReady,
    oauthError,
    hasGeminiApiKey,
    models: parsedModels.length ? parsedModels : CURATED_AGY_MODELS,
    platform: process.platform,
    managedBinDir: binDir,
  };
}

async function downloadText(url: string): Promise<string> {
  if (process.platform !== 'win32') {
    const curl = spawnSync('curl', ['-fsSL', url], {
      encoding: 'utf8',
      timeout: 60000,
      windowsHide: true,
    });
    if (curl.status === 0 && curl.stdout) return curl.stdout;
  }
  const response = await fetch(url, { signal: AbortSignal.timeout(60000) });
  if (!response.ok) throw new Error(`下载安装脚本失败（HTTP ${response.status}）`);
  return await response.text();
}

export async function installManagedAgy(
  dataDir: string,
  options: { force?: boolean } = {},
): Promise<{ binaryPath: string; version: string; managedBinDir: string }> {
  const runtimeDir = managedAgyDir(dataDir);
  const binDir = managedAgyBinDir(dataDir);
  const exe = executableName(process.platform);
  const targetBinary = resolve(binDir, exe);

  mkdirSync(binDir, { recursive: true, mode: 0o700 });
  if (options.force && existsSync(targetBinary)) {
    rmSync(targetBinary, { force: true });
  }

  if (!existsSync(targetBinary)) {
    const tmpDir = resolve(runtimeDir, `.tmp-install-${randomUUID()}`);
    mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
    try {
      if (process.platform === 'win32') {
        const script = await downloadText('https://antigravity.google/cli/install.ps1');
        const scriptPath = resolve(tmpDir, 'install.ps1');
        writeFileSync(scriptPath, script, 'utf8');
        const res = spawnSync(
          'powershell.exe',
          ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '--dir', binDir, '--skip-path', '--skip-aliases'],
          { encoding: 'utf8', timeout: 180000, windowsHide: true, env: { ...process.env } },
        );
        if (res.status !== 0) {
          throw new Error(`Windows 安装 agy 失败：${sanitizeOutput(res.stderr || res.stdout || res.error?.message || '退出码非 0')}`);
        }
      } else {
        const script = await downloadText('https://antigravity.google/cli/install.sh');
        const scriptPath = resolve(tmpDir, 'install.sh');
        const fakeHome = resolve(tmpDir, 'fake-home');
        mkdirSync(fakeHome, { recursive: true, mode: 0o700 });
        writeFileSync(scriptPath, script, { mode: 0o700 });
        const res = spawnSync('bash', [scriptPath, '--dir', binDir], {
          encoding: 'utf8',
          timeout: 180000,
          env: { ...process.env, HOME: fakeHome },
          windowsHide: true,
        });
        if (res.status !== 0) {
          throw new Error(`安装 agy 失败：${sanitizeOutput(res.stderr || res.stdout || res.error?.message || '退出码非 0')}`);
        }
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  if (!existsSync(targetBinary)) {
    throw new Error(`安装脚本执行完成，但未找到 ${targetBinary}`);
  }
  if (process.platform !== 'win32') {
    try { chmodSync(targetBinary, 0o755); } catch { /* ignore */ }
  }

  const verify = spawnSync(targetBinary, ['--version'], {
    encoding: 'utf8',
    timeout: 10000,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  if (verify.status !== 0) {
    throw new Error(`agy 自检失败：${sanitizeOutput(verify.stderr || verify.stdout || verify.error?.message || '无法执行')}`);
  }
  const version = sanitizeOutput(verify.stdout).split(/\s+/)[0] || 'unknown';
  writeFileSync(
    resolve(runtimeDir, 'component-manifest.json'),
    `${JSON.stringify({ ok: true, binaryPath: targetBinary, version, platform: process.platform, arch: process.arch, installedAt: new Date().toISOString() }, null, 2)}\n`,
    { mode: 0o600 },
  );

  return { binaryPath: targetBinary, version, managedBinDir: binDir };
}

export function launchAgyOAuthLogin(
  vault: Vault,
  dataDir: string,
): { launched: boolean; command: string; message: string } {
  const resolved = resolveAgyBinary(dataDir, vault.automation().agy?.binaryPath);
  if (resolved.source === 'missing') {
    throw new Error('未找到 agy CLI，请先点击“一键安装 agy”。');
  }

  const command = `"${resolved.binaryPath}"`;
  if (process.platform === 'darwin') {
    const runtimeDir = managedAgyDir(dataDir);
    mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    const scriptPath = resolve(runtimeDir, 'oauth-login.command');
    const escapedPath = resolved.binaryPath.replaceAll("'", "'\\''");
    writeFileSync(
      scriptPath,
      `#!/bin/bash\necho "正在启动 Antigravity CLI (agy) 完成 Google OAuth 登录..."\necho "请在打开的浏览器中完成登录；登录成功进入交互界面后即可关闭窗口并回到平台点击【重新检测登录】。"\n'${escapedPath}'\n`,
      { mode: 0o700 },
    );
    const child = spawn('open', ['-a', 'Terminal', scriptPath], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    return {
      launched: true,
      command,
      message: '已打开终端窗口启动 agy，请按提示在浏览器完成 Google 登录，完成后点击“重新检测登录”。',
    };
  }

  if (process.platform === 'win32') {
    const child = spawn('cmd.exe', ['/c', 'start', 'Antigravity OAuth Login', 'cmd.exe', '/k', `"${resolved.binaryPath}"`], {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    child.unref();
    return {
      launched: true,
      command,
      message: '已打开命令提示符窗口启动 agy，请按提示在浏览器完成 Google 登录，完成后点击“重新检测登录”。',
    };
  }

  return {
    launched: false,
    command,
    message: `当前系统请手动在终端执行 ${command} 完成一次 Google 账号登录，再回到页面点击“重新检测登录”。`,
  };
}
