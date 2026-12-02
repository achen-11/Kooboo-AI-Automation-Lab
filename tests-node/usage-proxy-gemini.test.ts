import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createConnection } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Database } from '../server/runtime.js';
import { Vault } from '../server/lib/vault.js';
import { AutomationStore } from '../server/automation/store.js';
import { RequestBudget } from '../server/automation/request-budget.js';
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

test('usageCapture queues concurrent Gemini API Key requests when maxConcurrent=1 without aborting in-flight request', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-gemini-q1-'));
  const db = new Database(join(dir, 'db.sqlite'));
  const store = new AutomationStore(db);
  const vault = new Vault(dir);
  const taskId = randomUUID();
  let inFlight = 0;
  let maxOverlap = 0;
  let callCount = 0;
  let firstStarted!: () => void;
  const waitFirst = new Promise<void>(resolve => { firstStarted = resolve; });
  let releaseFirst!: () => void;
  const holdFirst = new Promise<void>(resolve => { releaseFirst = resolve; });

  const upstream = createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    const idx = ++callCount;
    inFlight++;
    maxOverlap = Math.max(maxOverlap, inFlight);
    if (idx === 1) {
      firstStarted();
      await holdFirst;
    }
    inFlight--;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({
      modelVersion: 'gemini-4-hydrogen',
      responseId: `resp-${idx}`,
      candidates: [{ content: { parts: [{ text: `ok-${idx}` }] } }],
      usageMetadata: { promptTokenCount: 100 * idx, candidatesTokenCount: 10 * idx },
    }) + '\n\n');
  });

  let relay: Awaited<ReturnType<typeof usageCapture>> | undefined;
  try {
    await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
    const baseUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
    vault.updateAutomation({
      ...defaultAutomationSettings,
      evaluationBackend: 'agy',
      agy: { ...defaultAgySettings, authMode: 'gemini-api-key', model: 'gemini-4-hydrogen-low', baseUrl },
    });
    vault.update({ ...vault.get(), agyAuth: { geminiApiKey: 'real-gemini-secret' } });

    const policy = { key: `followup:${taskId}`, runKey: taskId, maxRequests: 10, maxTokens: 100_000, maxOutputTokens: 4096 };
    relay = await usageCapture(taskId, 'followup', store, vault, AbortSignal.timeout(5000), policy);

    const send = (text: string) => fetch(`${relay!.env.AUTOMATION_GEMINI_BASE_URL}/v1beta/models/gemini-4-hydrogen:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'x-goog-api-key': relay!.env.AUTOMATION_GEMINI_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts: [{ text }] }] }),
    });

    const p1 = send('first');
    await waitFirst;
    const p2 = send('second');
    await new Promise(done => setTimeout(done, 40));
    assert.equal(callCount, 1, 'second request must wait in queue while slot is held');
    assert.equal(relay.error, undefined);

    releaseFirst();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    await Promise.all([r1.text(), r2.text()]);
    await relay.close();
    assert.equal(relay.error, undefined);
    relay = undefined;

    assert.equal(maxOverlap, 1);
    assert.equal(callCount, 2);
    const entries = store.usage.entries(taskId);
    assert.equal(entries.length, 2);
    assert.ok(entries.every(e => e.status === 'completed'));
    assert.equal(new RequestBudget(db, policy).activeRequests(), 0);
  } finally {
    releaseFirst();
    await relay?.close();
    upstream.closeAllConnections();
    await new Promise<void>(done => upstream.close(() => done()));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('usageCapture queues 3rd concurrent Gemini request when maxConcurrent=2 and lets all 3 complete', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-gemini-q2-'));
  const db = new Database(join(dir, 'db.sqlite'));
  const store = new AutomationStore(db);
  const vault = new Vault(dir);
  const taskId = randomUUID();
  let inFlight = 0;
  let maxOverlap = 0;
  let callCount = 0;
  let twoStarted!: () => void;
  const waitTwo = new Promise<void>(resolve => { twoStarted = resolve; });
  let releaseHold!: () => void;
  const hold = new Promise<void>(resolve => { releaseHold = resolve; });

  const upstream = createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    const idx = ++callCount;
    inFlight++;
    maxOverlap = Math.max(maxOverlap, inFlight);
    if (idx === 2) twoStarted();
    if (idx <= 2) await hold;
    inFlight--;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({
      modelVersion: 'gemini-4-hydrogen',
      responseId: `resp-${idx}`,
      candidates: [{ content: { parts: [{ text: `ok-${idx}` }] } }],
      usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 10 },
    }) + '\n\n');
  });

  let relay: Awaited<ReturnType<typeof usageCapture>> | undefined;
  try {
    await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
    const baseUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
    vault.updateAutomation({
      ...defaultAutomationSettings,
      evaluationBackend: 'agy',
      agy: { ...defaultAgySettings, authMode: 'gemini-api-key', model: 'gemini-4-hydrogen-low', baseUrl },
    });
    vault.update({ ...vault.get(), agyAuth: { geminiApiKey: 'real-gemini-secret' } });

    const policy = { key: `evaluation:${taskId}`, runKey: `${taskId}:0`, maxRequests: 16, maxTokens: 1_000_000, maxOutputTokens: 4096, maxConcurrent: 2 };
    relay = await usageCapture(taskId, 'evaluation', store, vault, AbortSignal.timeout(5000), policy);

    const send = (text: string) => fetch(`${relay!.env.AUTOMATION_GEMINI_BASE_URL}/v1beta/models/gemini-4-hydrogen:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'x-goog-api-key': relay!.env.AUTOMATION_GEMINI_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts: [{ text }] }] }),
    });

    const p1 = send('b1');
    const p2 = send('b2');
    await waitTwo;
    const p3 = send('b3');
    await new Promise(done => setTimeout(done, 40));
    assert.equal(callCount, 2, '3rd request must queue while 2 slots are active');
    assert.equal(relay.error, undefined);

    releaseHold();
    const responses = await Promise.all([p1, p2, p3]);
    assert.deepEqual(responses.map(r => r.status), [200, 200, 200]);
    await Promise.all(responses.map(r => r.text()));
    await relay.close();
    assert.equal(relay.error, undefined);
    relay = undefined;

    assert.equal(maxOverlap, 2);
    assert.equal(callCount, 3);
    assert.equal(store.usage.entries(taskId).length, 3);
    assert.equal(new RequestBudget(db, policy).activeRequests(), 0);
  } finally {
    releaseHold();
    await relay?.close();
    upstream.closeAllConnections();
    await new Promise<void>(done => upstream.close(() => done()));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('usageCapture passes Gemini :countTokens through without budget slot, generationConfig mutation, or aborting active turn', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-gemini-ct-'));
  const db = new Database(join(dir, 'db.sqlite'));
  const store = new AutomationStore(db);
  const vault = new Vault(dir);
  const taskId = randomUUID();
  let streamStarted!: () => void;
  const waitStream = new Promise<void>(resolve => { streamStarted = resolve; });
  let releaseStream!: () => void;
  const holdStream = new Promise<void>(resolve => { releaseStream = resolve; });
  const seenCountTokensBodies: Array<Record<string, unknown>> = [];

  const upstream = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    if (new URL(req.url || '', 'http://127.0.0.1').pathname.endsWith(':countTokens')) {
      seenCountTokensBodies.push(JSON.parse(raw || '{}'));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ totalTokens: 42 }));
      return;
    }
    streamStarted();
    await holdStream;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({
      modelVersion: 'gemini-4-hydrogen',
      candidates: [{ content: { parts: [{ text: 'ok' }] } }],
      usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 5 },
    }) + '\n\n');
  });

  let relay: Awaited<ReturnType<typeof usageCapture>> | undefined;
  try {
    await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
    const baseUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
    vault.updateAutomation({
      ...defaultAutomationSettings,
      evaluationBackend: 'agy',
      agy: { ...defaultAgySettings, authMode: 'gemini-api-key', model: 'gemini-4-hydrogen-low', baseUrl },
    });
    vault.update({ ...vault.get(), agyAuth: { geminiApiKey: 'real-gemini-secret' } });

    const policy = { key: `followup:${taskId}`, runKey: taskId, maxRequests: 5, maxTokens: 100_000, maxOutputTokens: 4096 };
    relay = await usageCapture(taskId, 'followup', store, vault, AbortSignal.timeout(5000), policy);

    const streamPromise = fetch(`${relay.env.AUTOMATION_GEMINI_BASE_URL}/v1beta/models/gemini-4-hydrogen:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'x-goog-api-key': relay.env.AUTOMATION_GEMINI_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts: [{ text: 'hello' }] }] }),
    });
    await waitStream;

    const ctRes = await fetch(`${relay.env.AUTOMATION_GEMINI_BASE_URL}/v1beta/models/gemini-4-hydrogen:countTokens`, {
      method: 'POST',
      headers: { 'x-goog-api-key': relay.env.AUTOMATION_GEMINI_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts: [{ text: 'count me' }] }] }),
    });
    assert.equal(ctRes.status, 200);
    assert.deepEqual(await ctRes.json(), { totalTokens: 42 });
    assert.equal(seenCountTokensBodies.length, 1);
    assert.equal('generationConfig' in seenCountTokensBodies[0], false);
    assert.equal(relay.error, undefined);

    releaseStream();
    const streamRes = await streamPromise;
    assert.equal(streamRes.status, 200);
    await streamRes.text();
    await relay.close();
    assert.equal(relay.error, undefined);
    relay = undefined;

    assert.equal(store.usage.entries(taskId).length, 1);
    assert.equal(new RequestBudget(db, policy).state().requests, 1);
  } finally {
    releaseStream();
    await relay?.close();
    upstream.closeAllConnections();
    await new Promise<void>(done => upstream.close(() => done()));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('usageCapture handles client disconnect while queued without aborting active request or leaking slots', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-gemini-cancel-'));
  const db = new Database(join(dir, 'db.sqlite'));
  const store = new AutomationStore(db);
  const vault = new Vault(dir);
  const taskId = randomUUID();
  let callCount = 0;
  let firstStarted!: () => void;
  const waitFirst = new Promise<void>(resolve => { firstStarted = resolve; });
  let releaseFirst!: () => void;
  const holdFirst = new Promise<void>(resolve => { releaseFirst = resolve; });

  const upstream = createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    const idx = ++callCount;
    if (idx === 1) {
      firstStarted();
      await holdFirst;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({
      modelVersion: 'gemini-4-hydrogen',
      candidates: [{ content: { parts: [{ text: `ok-${idx}` }] } }],
      usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 5 },
    }) + '\n\n');
  });

  let relay: Awaited<ReturnType<typeof usageCapture>> | undefined;
  try {
    await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
    const baseUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
    vault.updateAutomation({
      ...defaultAutomationSettings,
      evaluationBackend: 'agy',
      agy: { ...defaultAgySettings, authMode: 'gemini-api-key', model: 'gemini-4-hydrogen-low', baseUrl },
    });
    vault.update({ ...vault.get(), agyAuth: { geminiApiKey: 'real-gemini-secret' } });

    const policy = { key: `followup:${taskId}`, runKey: taskId, maxRequests: 5, maxTokens: 100_000, maxOutputTokens: 4096 };
    relay = await usageCapture(taskId, 'followup', store, vault, AbortSignal.timeout(5000), policy);

    const p1 = fetch(`${relay.env.AUTOMATION_GEMINI_BASE_URL}/v1beta/models/gemini-4-hydrogen:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'x-goog-api-key': relay.env.AUTOMATION_GEMINI_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts: [{ text: 'first' }] }] }),
    });
    await waitFirst;

    const ac = new AbortController();
    const p2 = fetch(`${relay.env.AUTOMATION_GEMINI_BASE_URL}/v1beta/models/gemini-4-hydrogen:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'x-goog-api-key': relay.env.AUTOMATION_GEMINI_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts: [{ text: 'queued-abort' }] }] }),
      signal: ac.signal,
    });
    await new Promise(done => setTimeout(done, 30));
    ac.abort();
    await assert.rejects(() => p2);
    await new Promise(done => setTimeout(done, 30));
    assert.equal(relay.error, undefined);

    releaseFirst();
    const r1 = await p1;
    assert.equal(r1.status, 200);
    await r1.text();

    // Ensure slot is not leaked after queued disconnect:
    const r3 = await fetch(`${relay.env.AUTOMATION_GEMINI_BASE_URL}/v1beta/models/gemini-4-hydrogen:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'x-goog-api-key': relay.env.AUTOMATION_GEMINI_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts: [{ text: 'third' }] }] }),
    });
    assert.equal(r3.status, 200);
    await r3.text();
    await relay.close();
    assert.equal(relay.error, undefined);
    relay = undefined;

    assert.equal(callCount, 2);
    assert.equal(new RequestBudget(db, policy).activeRequests(), 0);
  } finally {
    releaseFirst();
    await relay?.close();
    upstream.closeAllConnections();
    await new Promise<void>(done => upstream.close(() => done()));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('usageCapture still blocks with 429 when an orphaned active reservation already exists in RequestBudget', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-gemini-orphan-'));
  const db = new Database(join(dir, 'db.sqlite'));
  const store = new AutomationStore(db);
  const vault = new Vault(dir);
  const taskId = randomUUID();
  const upstream = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });

  let relay: Awaited<ReturnType<typeof usageCapture>> | undefined;
  try {
    await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
    const baseUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
    vault.updateAutomation({
      ...defaultAutomationSettings,
      evaluationBackend: 'agy',
      agy: { ...defaultAgySettings, authMode: 'gemini-api-key', model: 'gemini-4-hydrogen-low', baseUrl },
    });
    vault.update({ ...vault.get(), agyAuth: { geminiApiKey: 'real-gemini-secret' } });

    const policy = { key: `followup:${taskId}`, runKey: taskId, maxRequests: 5, maxTokens: 100_000, maxOutputTokens: 4096 };
    new RequestBudget(db, policy).reserve('orphan-active', Buffer.from(JSON.stringify({ contents: [{ parts: [{ text: 'orphan' }] }] })), 'gemini');

    relay = await usageCapture(taskId, 'followup', store, vault, AbortSignal.timeout(5000), policy);
    const res = await fetch(`${relay.env.AUTOMATION_GEMINI_BASE_URL}/v1beta/models/gemini-4-hydrogen:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'x-goog-api-key': relay.env.AUTOMATION_GEMINI_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts: [{ text: 'new' }] }] }),
    });
    assert.equal(res.status, 429);
    assert.match(relay.error?.message || '', /同一预算仍有模型请求执行中/);
  } finally {
    await relay?.close();
    upstream.closeAllConnections();
    await new Promise<void>(done => upstream.close(() => done()));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('usageCapture does not let query or fragment :countTokens bypass Gemini budget or usage recording', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-gemini-bypass-'));
  const db = new Database(join(dir, 'db.sqlite'));
  const store = new AutomationStore(db);
  const vault = new Vault(dir);
  const taskId = randomUUID();
  const seen: Array<{ url: string; body: Record<string, unknown> }> = [];

  const upstream = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    seen.push({ url: req.url || '', body: JSON.parse(raw || '{}') });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      modelVersion: 'gemini-4-hydrogen',
      candidates: [{ content: { parts: [{ text: 'ok' }] } }],
      usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 5 },
    }));
  });

  let relay: Awaited<ReturnType<typeof usageCapture>> | undefined;
  try {
    await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
    const baseUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
    vault.updateAutomation({
      ...defaultAutomationSettings,
      evaluationBackend: 'agy',
      agy: { ...defaultAgySettings, authMode: 'gemini-api-key', model: 'gemini-4-hydrogen-low', baseUrl },
    });
    vault.update({ ...vault.get(), agyAuth: { geminiApiKey: 'real-gemini-secret' } });

    const policy = { key: `followup:${taskId}`, runKey: taskId, maxRequests: 5, maxTokens: 100_000, maxOutputTokens: 4096 };
    relay = await usageCapture(taskId, 'followup', store, vault, AbortSignal.timeout(5000), policy);

    const queryRes = await fetch(`${relay.env.AUTOMATION_GEMINI_BASE_URL}/v1beta/models/gemini-4-hydrogen:generateContent?hint=:countTokens`, {
      method: 'POST',
      headers: { 'x-goog-api-key': relay.env.AUTOMATION_GEMINI_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts: [{ text: 'q' }] }], generationConfig: { maxOutputTokens: 99999 } }),
    });
    assert.equal(queryRes.status, 200);
    await queryRes.text();

    const relayUrl = new URL(relay.env.AUTOMATION_GEMINI_BASE_URL);
    const rawPayload = JSON.stringify({ contents: [{ parts: [{ text: 'frag' }] }], generationConfig: { maxOutputTokens: 99999 } });
    const rawHttpResponse = await new Promise<string>((resolve, reject) => {
      const sock = createConnection({ host: relayUrl.hostname, port: Number(relayUrl.port) }, () => {
        sock.write(
          `POST /v1beta/models/gemini-4-hydrogen:generateContent#:countTokens HTTP/1.1\r\n` +
          `Host: ${relayUrl.host}\r\n` +
          `x-goog-api-key: ${relay!.env.AUTOMATION_GEMINI_KEY}\r\n` +
          `content-type: application/json\r\n` +
          `content-length: ${Buffer.byteLength(rawPayload)}\r\n` +
          `connection: close\r\n\r\n` +
          rawPayload,
        );
      });
      let out = '';
      sock.setEncoding('utf8');
      sock.on('data', chunk => { out += chunk; });
      sock.on('end', () => resolve(out));
      sock.on('error', reject);
    });
    assert.match(rawHttpResponse, /^HTTP\/1\.1 200 /);

    await relay.close();
    relay = undefined;

    assert.equal(seen.length, 2);
    assert.equal((seen[0].body.generationConfig as { maxOutputTokens: number }).maxOutputTokens, 4096);
    assert.equal((seen[1].body.generationConfig as { maxOutputTokens: number }).maxOutputTokens, 4096);
    assert.equal(store.usage.entries(taskId).length, 2);
    assert.equal(new RequestBudget(db, policy).state().requests, 2);
  } finally {
    await relay?.close();
    upstream.closeAllConnections();
    await new Promise<void>(done => upstream.close(() => done()));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('usageCapture prunes disconnected queued waiters so 35 sequential cancelled waiters do not hit maxQueue or abort active request', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-gemini-prune-'));
  const db = new Database(join(dir, 'db.sqlite'));
  const store = new AutomationStore(db);
  const vault = new Vault(dir);
  const taskId = randomUUID();
  let callCount = 0;
  let firstStarted!: () => void;
  const waitFirst = new Promise<void>(resolve => { firstStarted = resolve; });
  let releaseFirst!: () => void;
  const holdFirst = new Promise<void>(resolve => { releaseFirst = resolve; });

  const upstream = createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    const idx = ++callCount;
    if (idx === 1) {
      firstStarted();
      await holdFirst;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({
      modelVersion: 'gemini-4-hydrogen',
      candidates: [{ content: { parts: [{ text: `ok-${idx}` }] } }],
      usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 5 },
    }) + '\n\n');
  });

  let relay: Awaited<ReturnType<typeof usageCapture>> | undefined;
  try {
    await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
    const baseUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
    vault.updateAutomation({
      ...defaultAutomationSettings,
      evaluationBackend: 'agy',
      agy: { ...defaultAgySettings, authMode: 'gemini-api-key', model: 'gemini-4-hydrogen-low', baseUrl },
    });
    vault.update({ ...vault.get(), agyAuth: { geminiApiKey: 'real-gemini-secret' } });

    const policy = { key: `followup:${taskId}`, runKey: taskId, maxRequests: 10, maxTokens: 100_000, maxOutputTokens: 4096 };
    relay = await usageCapture(taskId, 'followup', store, vault, AbortSignal.timeout(8000), policy);

    const p1 = fetch(`${relay.env.AUTOMATION_GEMINI_BASE_URL}/v1beta/models/gemini-4-hydrogen:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'x-goog-api-key': relay.env.AUTOMATION_GEMINI_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts: [{ text: 'first' }] }] }),
    });
    await waitFirst;

    for (let i = 0; i < 35; i++) {
      const ac = new AbortController();
      const pending = fetch(`${relay.env.AUTOMATION_GEMINI_BASE_URL}/v1beta/models/gemini-4-hydrogen:streamGenerateContent?alt=sse`, {
        method: 'POST',
        headers: { 'x-goog-api-key': relay.env.AUTOMATION_GEMINI_KEY, 'content-type': 'application/json' },
        body: JSON.stringify({ contents: [{ parts: [{ text: `cancelled-${i}` }] }] }),
        signal: ac.signal,
      });
      await new Promise(done => setTimeout(done, 5));
      ac.abort();
      await assert.rejects(() => pending);
      await new Promise(done => setTimeout(done, 5));
    }
    assert.equal(relay.error, undefined);

    const pLast = fetch(`${relay.env.AUTOMATION_GEMINI_BASE_URL}/v1beta/models/gemini-4-hydrogen:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'x-goog-api-key': relay.env.AUTOMATION_GEMINI_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts: [{ text: 'live-after-cancelled' }] }] }),
    });
    await new Promise(done => setTimeout(done, 20));
    assert.equal(relay.error, undefined);

    releaseFirst();
    const [r1, rLast] = await Promise.all([p1, pLast]);
    assert.equal(r1.status, 200);
    assert.equal(rLast.status, 200);
    await Promise.all([r1.text(), rLast.text()]);
    await relay.close();
    assert.equal(relay.error, undefined);
    relay = undefined;

    assert.equal(callCount, 2);
    assert.equal(new RequestBudget(db, policy).activeRequests(), 0);
  } finally {
    releaseFirst();
    await relay?.close();
    upstream.closeAllConnections();
    await new Promise<void>(done => upstream.close(() => done()));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
