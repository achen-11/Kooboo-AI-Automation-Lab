import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Vault } from '../server/lib/vault.js';
import { managedAgyBinDir, parseAgyModelsOutput, resolveAgyBinary } from '../server/automation/agy-runtime.js';
import { defaultAgySettings, defaultAutomationSettings, resolveEvaluationModel } from '../shared/automation.js';

test('resolveAgyBinary follows custom > managed > system > missing precedence across macOS and Windows', () => {
  const dataDir = '/tmp/lab-data';
  const managedMac = resolve(managedAgyBinDir(dataDir), 'agy');
  const customMac = '/opt/custom/agy';
  const systemMac = '/Users/dev/.local/bin/agy';

  assert.deepEqual(
    resolveAgyBinary(dataDir, customMac, {
      platform: 'darwin',
      env: { PATH: '/Users/dev/.local/bin' },
      homeDir: '/Users/dev',
      exists: p => [customMac, managedMac, systemMac].includes(p),
    }),
    { source: 'custom', binaryPath: resolve(customMac) },
  );

  assert.deepEqual(
    resolveAgyBinary(dataDir, '/missing/agy', {
      platform: 'darwin',
      env: { PATH: '/Users/dev/.local/bin' },
      homeDir: '/Users/dev',
      exists: p => [managedMac, systemMac].includes(p),
    }),
    { source: 'managed', binaryPath: managedMac },
  );

  assert.deepEqual(
    resolveAgyBinary(dataDir, '', {
      platform: 'darwin',
      env: { PATH: '' },
      homeDir: '/Users/dev',
      exists: p => p === systemMac,
    }),
    { source: 'system', binaryPath: systemMac },
  );

  const managedWin = resolve(managedAgyBinDir(dataDir), 'agy.exe');
  const systemWin = resolve('C:\\Users\\dev\\AppData\\Local', 'agy', 'bin', 'agy.exe');
  assert.deepEqual(
    resolveAgyBinary(dataDir, '', {
      platform: 'win32',
      env: { PATH: '', LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local' },
      exists: p => p === systemWin,
    }),
    { source: 'system', binaryPath: systemWin },
  );
  assert.deepEqual(
    resolveAgyBinary(dataDir, '', {
      platform: 'win32',
      env: { PATH: '' },
      exists: p => p === managedWin,
    }),
    { source: 'managed', binaryPath: managedWin },
  );
  assert.deepEqual(
    resolveAgyBinary(dataDir, '', { platform: 'darwin', env: { PATH: '' }, exists: () => false }),
    { source: 'missing', binaryPath: '' },
  );
});

test('parseAgyModelsOutput strips ANSI spinner frames and parses slugs and labels', () => {
  const sample = [
    '\r\u001b[2K⠋ Fetching available models...\r\u001b[2Kgemini-4-neon-high             Gemini 4 Neon (High)',
    'gemini-3.8-flash-medium        Gemini 3.8 Flash (Medium)',
    'gemini-3.8-flash-medium        Gemini 3.8 Flash (Medium)',
    '',
  ].join('\n');
  assert.deepEqual(parseAgyModelsOutput(sample), [
    { slug: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
    { slug: 'gemini-3.8-flash-medium', label: 'Gemini 3.8 Flash (Medium)' },
  ]);
});

test('parseAgyModelsOutput parses non-TTY tab-separated output and ignores single-space error prose', () => {
  const tsv = [
    'gemini-4-neon-high\tGemini 4 Neon (High)',
    'gemini-3.8-flash-medium\tGemini 3.8 Flash (Medium)',
    'error authentication required',
  ].join('\n');
  assert.deepEqual(parseAgyModelsOutput(tsv), [
    { slug: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
    { slug: 'gemini-3.8-flash-medium', label: 'Gemini 3.8 Flash (Medium)' },
  ]);
});

test('Vault stores agyAuth.geminiApiKey encrypted and independent of model.apiKey', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-vault-'));
  try {
    const vault = new Vault(dir);
    assert.equal(vault.public().agyAuth.hasGeminiApiKey, false);

    const saved = vault.update({
      ...vault.public(),
      model: { endpoint: 'https://api.deepseek.com/responses', name: 'deepseek-flash', apiKey: 'codex-secret' },
      agyAuth: { geminiApiKey: 'gemini-secret' },
    });
    assert.equal(saved.model.hasApiKey, true);
    assert.equal(saved.agyAuth.hasGeminiApiKey, true);
    assert.equal('geminiApiKey' in saved.agyAuth, false);
    assert.equal(vault.get().model.apiKey, 'codex-secret');
    assert.equal(vault.get().agyAuth?.geminiApiKey, 'gemini-secret');

    // Updating codex key preserves gemini key
    vault.update({
      ...vault.public(),
      model: { endpoint: 'https://api.deepseek.com/responses', name: 'deepseek-flash', apiKey: 'codex-secret-2' },
    });
    assert.equal(vault.get().agyAuth?.geminiApiKey, 'gemini-secret');

    // Clearing gemini key keeps codex key
    const cleared = vault.update({
      ...vault.public(),
      model: { endpoint: 'https://api.deepseek.com/responses', name: 'deepseek-flash', apiKey: '' },
      agyAuth: { clearGeminiApiKey: true },
    });
    assert.equal(cleared.agyAuth.hasGeminiApiKey, false);
    assert.equal(vault.get().model.apiKey, 'codex-secret-2');

    const auto = vault.updateAutomation({
      ...defaultAutomationSettings,
      evaluationBackend: 'agy',
      agy: { ...defaultAgySettings, authMode: 'gemini-api-key', model: 'gemini-4-neon-high', effort: 'high', baseUrl: 'https://proxy.example.com' },
    });
    const resolved = resolveEvaluationModel(auto);
    assert.deepEqual(resolved, {
      backend: 'agy',
      authMode: 'gemini-api-key',
      name: 'gemini-4-neon-high',
      endpoint: 'https://proxy.example.com',
      effort: 'high',
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
