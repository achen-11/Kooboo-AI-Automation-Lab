import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Vault } from '../server/lib/vault.js';
import { agyClient, buildAgySessionSettings, formatAgyTurnPrompt, normalizeAgyUsage } from '../server/automation/agy-client.js';
import { defaultAgySettings, defaultAutomationSettings } from '../shared/automation.js';

function createFakeAgyStub(dir: string): string {
  const scriptPath = resolve(dir, process.platform === 'win32' ? 'fake-agy.mjs' : 'fake-agy');
  const code = `#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const argValue = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
const settingsFile = argValue('--settings');
const schemaFile = argValue('--json-schema');
const convArg = argValue('--conversation');
const modelArg = argValue('--model');
let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { stdin += chunk; });
process.stdin.on('end', () => {
  const line = stdin.trim().split('\\n').filter(Boolean).pop() || '{}';
  const payload = JSON.parse(line);
  const prompt = String(payload?.message?.content || '');
  const settings = settingsFile ? JSON.parse(readFileSync(settingsFile, 'utf8')) : null;
  const schema = schemaFile ? JSON.parse(readFileSync(schemaFile, 'utf8')) : null;
  if (prompt.includes('TRIGGER_SLEEP')) {
    setTimeout(() => process.exit(0), 10000);
    return;
  }
  if (prompt.includes('TRIGGER_FAIL')) {
    console.log(JSON.stringify({
      event: 'result',
      result: { conversation_id: 'conv-fail', status: 'ERROR', error: 'Upstream rejected secret=' + (process.env.GEMINI_API_KEY || ''), usage: {} }
    }));
    process.exit(1);
  }
  const convId = convArg || 'conv-turn-1';
  if (process.env.RECORD_FILE) {
    writeFileSync(process.env.RECORD_FILE, JSON.stringify({
      args,
      convArg,
      modelArg,
      settings,
      schema,
      prompt,
      geminiKey: process.env.GEMINI_API_KEY ?? null,
      geminiBase: process.env.GOOGLE_GEMINI_BASE_URL ?? null,
    }));
  }
  console.log(JSON.stringify({ event: 'init', conversation_id: convId, init: { model: modelArg } }));
  console.log(JSON.stringify({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: 1,
      state: 'DONE',
      step_type: 'tool',
      tool_name: 'read_file',
      tool_info: { name: 'read_file', parameters: { Path: '/tmp/sample.png' } }
    }
  }));
  console.log(JSON.stringify({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: 2,
      state: 'DONE',
      step_type: 'tool',
      tool_name: 'run_command',
      tool_info: { name: 'run_command', parameters: { CommandLine: 'node inspect.mjs' }, output: 'ok' }
    }
  }));
  const structured = schema ? { ok: true, turn: convArg ? 2 : 1 } : undefined;
  console.log(JSON.stringify({
    event: 'result',
    result: {
      conversation_id: convId,
      status: 'SUCCESS',
      response: structured ? '\`\`\`json\\n' + JSON.stringify(structured) + '\\n\`\`\`' : 'plain ok',
      ...(structured ? { structured_output: structured } : {}),
      usage: { input_tokens: 120, cache_read_tokens: 400, output_tokens: 30, thinking_tokens: 15 }
    }
  }));
});
`;
  writeFileSync(scriptPath, code, { mode: 0o755 });
  if (process.platform !== 'win32') chmodSync(scriptPath, 0o755);
  return scriptPath;
}

test('normalizeAgyUsage adds cache_read_tokens into input_tokens so cached <= input holds', () => {
  const usage = normalizeAgyUsage({
    input_tokens: 3536,
    cache_read_tokens: 19252,
    output_tokens: 86,
    thinking_tokens: 12,
  });
  assert.deepEqual(usage, {
    input_tokens: 22788,
    cached_input_tokens: 19252,
    cache_write_input_tokens: 0,
    output_tokens: 86,
    reasoning_output_tokens: 12,
  });
});

test('buildAgySessionSettings sets strict read-only permissions and auth provider', () => {
  const ro = buildAgySessionSettings({ authMode: 'oauth', sandboxMode: 'read-only', networkAccessEnabled: false });
  assert.equal(ro.modelProvider, undefined);
  assert.equal(ro.toolPermission, 'request-review');
  assert.deepEqual(ro.permissions, {
    allow: ['read_file(*)'],
    deny: ['write_file(*)', 'command(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)'],
  });

  const rw = buildAgySessionSettings({ authMode: 'gemini-api-key', sandboxMode: 'workspace-write', networkAccessEnabled: true });
  assert.equal(rw.modelProvider, 'gemini');
  assert.equal(rw.toolPermission, 'always-proceed');
  assert.deepEqual(rw.permissions, {
    deny: ['read_url(*)', 'execute_url(*)', 'mcp(*)'],
  });
});

test('formatAgyTurnPrompt extracts external image dirs and appends read_file guidance', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-prompt-'));
  try {
    const work = join(dir, 'work');
    const ext = join(dir, 'external-shots');
    mkdirSync(work, { recursive: true });
    mkdirSync(ext, { recursive: true });
    const formatted = formatAgyTurnPrompt([
      { type: 'text', text: 'Check this page' },
      { type: 'local_image', path: join(work, 'a.png') },
      { type: 'local_image', path: join(ext, 'b.png') },
    ], work);
    assert.deepEqual(formatted.addDirs, [resolve(ext)]);
    assert.match(formatted.promptText, /read_file/);
    assert.ok(formatted.promptText.includes(resolve(ext, 'b.png')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('agyClient executes multi-turn headless stream, cleans temp files, enforces auth isolation, and masks secrets', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-client-'));
  const prevGeminiKey = process.env.GEMINI_API_KEY;
  const prevGeminiBase = process.env.GOOGLE_GEMINI_BASE_URL;
  try {
    process.env.GEMINI_API_KEY = 'stray-shell-key-should-be-stripped-in-oauth';
    process.env.GOOGLE_GEMINI_BASE_URL = 'https://stray.example.com';

    const stub = createFakeAgyStub(dir);
    const vault = new Vault(dir);
    const work = join(dir, 'work');
    const recordFile = join(dir, 'record.json');
    const pidFile = join(dir, 'run.pid');

    vault.updateAutomation({
      ...defaultAutomationSettings,
      evaluationBackend: 'agy',
      agy: { ...defaultAgySettings, authMode: 'oauth', model: 'gemini-3.8-flash-low', binaryPath: stub },
    });

    const client = agyClient(vault, dir, { RECORD_FILE: recordFile }, undefined, pidFile);
    const thread = client.startThread({ workingDirectory: work, sandboxMode: 'read-only', networkAccessEnabled: false });

    const schema = { type: 'object', properties: { ok: { type: 'boolean' }, turn: { type: 'integer' } }, required: ['ok', 'turn'] };
    const events1: string[] = [];
    const stream1 = await thread.runStreamed('Evaluate', { outputSchema: schema });
    let final1 = '';
    for await (const ev of stream1.events) {
      events1.push(ev.type);
      if (ev.type === 'item.completed' && ev.item.type === 'agent_message') final1 = ev.item.text;
    }
    assert.equal(thread.id, 'conv-turn-1');
    assert.equal(final1, JSON.stringify({ ok: true, turn: 1 }));
    assert.ok(events1.includes('thread.started'));
    assert.ok(events1.includes('turn.completed'));
    assert.ok(existsSync(pidFile));

    const rec1 = JSON.parse(readFileSync(recordFile, 'utf8'));
    assert.equal(rec1.geminiKey, null, 'oauth mode must strip stray GEMINI_API_KEY');
    assert.equal(rec1.geminiBase, null, 'oauth mode must strip stray GOOGLE_GEMINI_BASE_URL');
    assert.equal(rec1.settings.toolPermission, 'request-review');
    assert.deepEqual(rec1.schema, schema);

    // Turn 2 on same thread should pass --conversation conv-turn-1
    const turn2 = await thread.run('Repair', { outputSchema: schema });
    assert.equal(turn2.finalResponse, JSON.stringify({ ok: true, turn: 2 }));
    assert.equal(turn2.usage?.input_tokens, 520);
    assert.equal(turn2.usage?.cached_input_tokens, 400);
    const rec2 = JSON.parse(readFileSync(recordFile, 'utf8'));
    assert.equal(rec2.convArg, 'conv-turn-1');

    // Session temp files should be cleaned up
    const sessionFiles = readdirSync(join(dir, 'agy-runtime', 'sessions'));
    assert.equal(sessionFiles.length, 0);

    // Switch to gemini-api-key mode and test secret masking on failure
    vault.update({ ...vault.get(), agyAuth: { geminiApiKey: 'super-secret-gemini-key' } });
    vault.updateAutomation({
      ...vault.automation(),
      agy: { ...defaultAgySettings, authMode: 'gemini-api-key', model: 'gemini-3.8-flash-medium', baseUrl: 'https://gemini.proxy.example/custom', binaryPath: stub },
    });
    const apiClient = agyClient(vault, dir, { RECORD_FILE: recordFile });
    const apiThread = apiClient.startThread({ workingDirectory: work, sandboxMode: 'workspace-write', networkAccessEnabled: true });
    await apiThread.run('Run ok');
    const rec3 = JSON.parse(readFileSync(recordFile, 'utf8'));
    assert.equal(rec3.geminiKey, 'super-secret-gemini-key');
    assert.equal(rec3.geminiBase, 'https://gemini.proxy.example/custom');
    assert.equal(rec3.settings.modelProvider, 'gemini');

    await assert.rejects(() => apiThread.run('TRIGGER_FAIL'), err => {
      assert.ok(err instanceof Error);
      assert.ok(!err.message.includes('super-secret-gemini-key'));
      assert.match(err.message, /\[已隐藏\]/);
      return true;
    });

    // AbortSignal kills process cleanly
    await assert.rejects(() => apiThread.run('TRIGGER_SLEEP', { signal: AbortSignal.timeout(150) }), /取消|aborted/i);
  } finally {
    if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGeminiKey;
    if (prevGeminiBase === undefined) delete process.env.GOOGLE_GEMINI_BASE_URL;
    else process.env.GOOGLE_GEMINI_BASE_URL = prevGeminiBase;
    rmSync(dir, { recursive: true, force: true });
  }
});
