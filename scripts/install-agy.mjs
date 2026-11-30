#!/usr/bin/env node
// Provision project-owned agy CLI binary inside .data/agy-runtime/bin without altering global shell profiles.
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = resolve(process.env.EVALUATOR_DATA_DIR || resolve(root, '.data'));
const runtimeDir = resolve(dataDir, 'agy-runtime');
const binDir = resolve(runtimeDir, 'bin');
const windows = process.platform === 'win32';
const exe = windows ? 'agy.exe' : 'agy';
const managedBinary = resolve(binDir, exe);
const checkOnly = process.argv.includes('--check');
const force = process.argv.includes('--force');

function fail(message) {
  console.error(message);
  process.exit(1);
}

function isFile(filePath) {
  try { return statSync(filePath).isFile(); } catch { return false; }
}

function findBinary() {
  if (isFile(managedBinary)) return { source: 'managed', binaryPath: managedBinary };
  const pathDirs = (process.env.PATH || '').split(delimiter).filter(Boolean);
  const defaults = windows
    ? [process.env.LOCALAPPDATA ? resolve(process.env.LOCALAPPDATA, 'agy', 'bin') : ''].filter(Boolean)
    : [resolve(homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'];
  for (const dir of [...pathDirs, ...defaults]) {
    const candidate = resolve(dir, exe);
    if (isFile(candidate)) return { source: 'system', binaryPath: candidate };
  }
  return null;
}

async function downloadText(url) {
  if (!windows) {
    const curl = spawnSync('curl', ['-fsSL', url], { encoding: 'utf8', timeout: 60000, windowsHide: true });
    if (curl.status === 0 && curl.stdout) return curl.stdout;
  }
  const response = await fetch(url, { signal: AbortSignal.timeout(60000) });
  if (!response.ok) throw new Error(`Failed to download ${url}: HTTP ${response.status}`);
  return await response.text();
}

if (checkOnly) {
  const found = findBinary();
  if (!found) fail('agy CLI is missing. Run npm run install:agy or install from Settings.');
  const check = spawnSync(found.binaryPath, ['--version'], { encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  if (check.status !== 0) fail(check.stderr || 'agy --version check failed.');
  console.log(JSON.stringify({ ok: true, ...found, version: (check.stdout || '').trim().split(/\s+/)[0] || '' }, null, 2));
  process.exit(0);
}

mkdirSync(binDir, { recursive: true, mode: 0o700 });
if (force && existsSync(managedBinary)) rmSync(managedBinary, { force: true });

if (!existsSync(managedBinary)) {
  const tmpDir = resolve(runtimeDir, `.tmp-install-${randomUUID()}`);
  mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  try {
    if (windows) {
      const scriptPath = resolve(tmpDir, 'install.ps1');
      writeFileSync(scriptPath, await downloadText('https://antigravity.google/cli/install.ps1'), 'utf8');
      const res = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '--dir', binDir, '--skip-path', '--skip-aliases'], {
        cwd: root, stdio: 'inherit', timeout: 180000, windowsHide: true,
      });
      if (res.status !== 0) fail('Unable to install managed agy CLI on Windows.');
    } else {
      const scriptPath = resolve(tmpDir, 'install.sh');
      const fakeHome = resolve(tmpDir, 'fake-home');
      mkdirSync(fakeHome, { recursive: true, mode: 0o700 });
      writeFileSync(scriptPath, await downloadText('https://antigravity.google/cli/install.sh'), { mode: 0o700 });
      const res = spawnSync('bash', [scriptPath, '--dir', binDir], {
        cwd: root, stdio: 'inherit', timeout: 180000, env: { ...process.env, HOME: fakeHome }, windowsHide: true,
      });
      if (res.status !== 0) fail('Unable to install managed agy CLI.');
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

if (!existsSync(managedBinary)) fail(`Managed agy binary was not found at ${managedBinary}`);
if (!windows) {
  try { chmodSync(managedBinary, 0o755); } catch { /* ignore */ }
}

const verify = spawnSync(managedBinary, ['--version'], { encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
if (verify.status !== 0) fail(verify.stderr || 'Managed agy selfcheck failed.');
const version = (verify.stdout || '').trim().split(/\s+/)[0] || '';
const manifest = { ok: true, binaryPath: managedBinary, version, os: process.platform, architecture: process.arch, provisionedAt: new Date().toISOString() };
writeFileSync(resolve(runtimeDir, 'component-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
console.log(JSON.stringify(manifest, null, 2));
