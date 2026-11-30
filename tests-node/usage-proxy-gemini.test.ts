import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Database } from '../server/runtime.js';
import { Vault } from '../server/lib/vault.js';
import { AutomationStore } from '../server/automation/store.js';
import { usageCapture } from '../server/automation/usage-proxy.js';
import { defaultAgySettings, defaultAutomationSettings } from '../shared/automation.js';

test('usageCapture relays Gemini API Key requests, clamps generationConfig.maxOutputTokens, records usageMetadata, and enforces 429 budget', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-gemini-'));
  const db = new Database(join(dir, 'db.sqlite'));
  const store = new AutomationStore(db);
  const vault = new Vault(dir);
  const taskId = randomUUID();
  const seen: Array<{ url: string; apiKey: string | string[] | undefined; body: Record<string, unknown> }> = [];

  const upstream = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    seen.push({
      url: req.url || '',
      apiKey: req.headers['x-goog-api-key'],
      body: JSON.parse(raw || '{}'),
    });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({
      modelVersion: 'gemini-3.8-flash-001',
      responseId: 'resp-gem-1',
      candidates: [{ content: { parts: [{ text: 'ok' }] } }],
      usageMetadata: {
        promptTokenCount: 1000,
        candidatesTokenCount: 150,
        cachedContentTokenCount: 400,
        thoughtsTokenCount: 50,
      },
    }) + '\n\n');
  });

  let relay: Awaited<ReturnType<typeof usageCapture>> | undefined;
  try {
    await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
    const baseUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;

    vault.updateAutomation({
      ...defaultAutomationSettings,
      evaluationBackend: 'agy',
      agy: { ...defaultAgySettings, authMode: 'gemini-api-key', model: 'gemini-3.8-flash-medium', baseUrl },
    });

    // Missing key fails fast before starting relay
    await assert.rejects(
      () => usageCapture(taskId, 'evaluation', store, vault, AbortSignal.timeout(5000)),
      /尚未配置 Gemini API Key/,
    );

    vault.update({ ...vault.get(), agyAuth: { geminiApiKey: 'real-gemini-secret' } });
    relay = await usageCapture(taskId, 'evaluation', store, vault, AbortSignal.timeout(5000), {
      key: `evaluation:${taskId}`,
      runKey: `${taskId}:0`,
      maxRequests: 1,
      maxTokens: 50000,
      maxOutputTokens: 4096,
    });

    assert.ok(relay.env.AUTOMATION_GEMINI_BASE_URL?.startsWith('http://127.0.0.1:'));
    assert.ok(relay.env.AUTOMATION_GEMINI_KEY);

    // Wrong auth header gets 401
    const unauthorized = await fetch(`${relay.env.AUTOMATION_GEMINI_BASE_URL}/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'x-goog-api-key': 'wrong-token' },
      body: '{}',
    });
    assert.equal(unauthorized.status, 401);

    const reqBody = {
      contents: [{ parts: [{ text: 'hello' }, { inlineData: { mimeType: 'image/png', data: 'AAAA' } }] }],
      generationConfig: { maxOutputTokens: 99999 },
    };
    const first = await fetch(`${relay.env.AUTOMATION_GEMINI_BASE_URL}/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'x-goog-api-key': relay.env.AUTOMATION_GEMINI_KEY, 'content-type': 'application/json' },
      body: JSON.stringify(reqBody),
    });
    assert.equal(first.status, 200);
    await first.text();

    assert.equal(seen.length, 1);
    assert.equal(seen[0].apiKey, 'real-gemini-secret');
    assert.equal((seen[0].body.generationConfig as { maxOutputTokens: number }).maxOutputTokens, 4096);
    assert.equal('max_output_tokens' in seen[0].body, false);

    const entries = store.usage.entries(taskId);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].source, 'agy');
    assert.equal(entries[0].status, 'completed');
    assert.equal(entries[0].responseModel, 'gemini-3.8-flash-001');
    assert.deepEqual(entries[0].tokens, { input: 1000, output: 150, cached: 400, reasoning: 50 });

    // Second request exceeds maxRequests: 1 -> 429
    const second = await fetch(`${relay.env.AUTOMATION_GEMINI_BASE_URL}/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'x-goog-api-key': relay.env.AUTOMATION_GEMINI_KEY, 'content-type': 'application/json' },
      body: JSON.stringify(reqBody),
    });
    assert.equal(second.status, 429);
    assert.match(relay.error?.message || '', /上限/);
  } finally {
    await relay?.close();
    upstream.closeAllConnections();
    await new Promise<void>(done => upstream.close(() => done()));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('usageCapture OAuth mode records turn usage and aborts signal when token budget is exceeded', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-oauth-'));
  const db = new Database(join(dir, 'db.sqlite'));
  const store = new AutomationStore(db);
  const vault = new Vault(dir);
  const taskId = randomUUID();
  try {
    vault.updateAutomation({
      ...defaultAutomationSettings,
      evaluationBackend: 'agy',
      agy: { ...defaultAgySettings, authMode: 'oauth', model: 'gemini-3.8-flash-medium' },
    });
    const relay = await usageCapture(taskId, 'evaluation', store, vault, AbortSignal.timeout(5000), {
      key: `evaluation:${taskId}`,
      runKey: `${taskId}:0`,
      maxRequests: 5,
      maxTokens: 1000,
    });
    assert.deepEqual(relay.env, {});
    relay.fallback({ input_tokens: 400, cached_input_tokens: 100, output_tokens: 50 }, Date.now() - 10);
    assert.equal(relay.signal.aborted, false);
    relay.fallback({ input_tokens: 800, cached_input_tokens: 200, output_tokens: 100 }, Date.now() - 10);
    assert.equal(relay.signal.aborted, true);
    assert.match(relay.error?.message || '', /预算上限/);
    const entries = store.usage.entries(taskId);
    assert.equal(entries.length, 2);
    assert.equal(entries[0].source, 'agy');
    assert.equal(entries[0].endpoint, 'agy://oauth');
    await relay.close();
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
