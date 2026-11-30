import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createApp } from '../server/app.js';
import {
  applyBoundedVerdictCaps,
  buildBoundedCheckerPrompt,
  DEFAULT_ANTI_PATTERN_RULES,
} from '../server/automation/bounded-checker-rules.js';
import type { evaluationBrowser } from '../server/automation/browser.js';
import { codexClient, executeEvaluation } from '../server/automation/evaluator.js';
import { advanceOptimization, applyOptimizationAction } from '../server/automation/optimization.js';
import type { PageScreenshotsReceipt, ScreenshotReceipt } from '../server/automation/page-screenshots.js';
import { AutomationStore } from '../server/automation/store.js';
import { evaluateVisualPrecheckSignals, type RawViewportPrecheckSnapshot } from '../server/automation/visual-precheck.js';
import { Vault } from '../server/lib/vault.js';
import { Database } from '../server/runtime.js';
import {
  computeOverallScore,
  defaultAutomationSettings,
  defaultOptimizationPolicy,
  SALES_DEMO_UPGRADE_RULE_PRESET,
  type Assessment,
  type AutomationReport,
  type MaterialFile,
} from '../shared/automation.js';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ1cAAAAASUVORK5CYII=',
  'base64',
);

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of bytes) {
    c ^= byte;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeUniquePng(label: string): Buffer {
  const typeAndData = Buffer.concat([Buffer.from('tEXt', 'ascii'), Buffer.from(`Comment\0${label}`, 'utf8')]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(typeAndData.length - 4, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typeAndData), 0);
  return Buffer.concat([TINY_PNG.subarray(0, -12), length, typeAndData, crc, TINY_PNG.subarray(-12)]);
}

test('computeOverallScore weights Plan A criteria accurately (desktop 90 + mobile 10)', () => {
  const criteria = SALES_DEMO_UPGRADE_RULE_PRESET.criteria;
  const assessments: Assessment[] = [
    { criterionId: 'hero-impact', viewport: 'desktop', score: 80, passed: true, reason: 'ok', evidence: ['d.png'] },
    { criterionId: 'design-craft', viewport: 'desktop', score: 80, passed: true, reason: 'ok', evidence: ['d.png'] },
    { criterionId: 'brand-fit', viewport: 'desktop', score: 80, passed: true, reason: 'ok', evidence: ['d.png'] },
    { criterionId: 'upgrade-value', viewport: 'desktop', score: 80, passed: true, reason: 'ok', evidence: ['d.png'] },
    { criterionId: 'homepage-layout', viewport: 'desktop', score: 80, passed: true, reason: 'ok', evidence: ['d.png'] },
    { criterionId: 'mobile-visual', viewport: 'mobile', score: 60, passed: false, reason: 'tight', evidence: ['m.png'] },
  ];
  assert.equal(computeOverallScore(assessments, criteria), 78);

  const partial = [...assessments.slice(0, 5), { ...assessments[5], score: null, passed: null }];
  assert.equal(computeOverallScore(partial, criteria), null);
  assert.equal(computeOverallScore([], criteria), null);
});

test('buildBoundedCheckerPrompt injects ruleSop, ruleReferences, contentSiteDigest and separates role=content images', () => {
  const prompt = buildBoundedCheckerPrompt({
    scenario: 'upgrade',
    scope: 'homepage',
    siteUrl: 'https://advocatuur-weiland.kooboo.nl/',
    description: 'Law firm upgrade for Advocatuur Weiland',
    ruleSop: SALES_DEMO_UPGRADE_RULE_PRESET.sop,
    ruleReferences: SALES_DEMO_UPGRADE_RULE_PRESET.references,
    contentSiteDigest: '源站 URL：https://www.advocatuurweiland.nl/\n源站标题：Advocatuur Weiland\n源站可见正文摘录：Arbeidsrecht & Ondernemingsrecht in Utrecht',
    criteria: SALES_DEMO_UPGRADE_RULE_PRESET.criteria,
    presetOutOfScope: ['子页面与表单后台'],
    precheckDigest: '无程序信号',
    imageManifestLines: [
      'target-d.png (role=target, viewport=desktop, 1440x900, action=take_page_screenshots, scrollY=0)',
      'ref-d.png (role=reference, viewport=desktop, 1440x900, action=take_page_screenshots, scrollY=0)',
      'content-d.png (role=content, viewport=desktop, 1440x900, action=take_page_screenshots, scrollY=0)',
    ],
    hasReference: true,
    viewports: ['desktop', 'mobile'],
    antiPatternRules: [...DEFAULT_ANTI_PATTERN_RULES],
  });

  assert.match(prompt, /【已发布评测规则 SOP 与角色视角/);
  assert.match(prompt, /欧美商业网站设计总监/);
  assert.match(prompt, /综合销售总分/);
  assert.match(prompt, /【客户原网站核心可见信息摘要/);
  assert.match(prompt, /Advocatuur Weiland/);
  assert.match(prompt, /客户原网站（content，用于对比升级幅度与核对企业商业信息）截图：/);
  assert.match(prompt, /R-FACT-01/);
  assert.match(prompt, /R-AESTHETIC-01/);
  assert.match(prompt, /recommendedAction/);
});

test('applyBoundedVerdictCaps enforces R-FACT-01 veto and R-AESTHETIC-01 aesthetic cap with recommendedAction consistency', () => {
  const criteria = SALES_DEMO_UPGRADE_RULE_PRESET.criteria;
  const highAssessments: Assessment[] = [
    { criterionId: 'hero-impact', viewport: 'desktop', score: 90, passed: true, reason: 'ok', evidence: ['d.png'] },
    { criterionId: 'design-craft', viewport: 'desktop', score: 90, passed: true, reason: 'ok', evidence: ['d.png'] },
    { criterionId: 'brand-fit', viewport: 'desktop', score: 90, passed: true, reason: 'ok', evidence: ['d.png'] },
    { criterionId: 'upgrade-value', viewport: 'desktop', score: 90, passed: true, reason: 'ok', evidence: ['d.png'] },
    { criterionId: 'homepage-layout', viewport: 'desktop', score: 90, passed: true, reason: 'ok', evidence: ['d.png'] },
    { criterionId: 'mobile-visual', viewport: 'mobile', score: 90, passed: true, reason: 'ok', evidence: ['m.png'] },
  ];

  // Clean passing evaluation preserves PASS + salesDemoReady=true
  const passVerdict = applyBoundedVerdictCaps({
    assessments: structuredClone(highAssessments),
    issues: [],
    criteria,
    threshold: 80,
    coverage: { verified: ['首页桌面与移动端'], unverified: [], outOfScope: [] },
    presetOutOfScope: [],
    humanSummary: {
      verdict: 'ready',
      recommendedAction: 'PASS',
      salesDemoReady: true,
      confidence: 'high',
      headline: '可直接作销售 Demo',
      highlights: ['首屏视觉突出'],
      topFixes: [],
    },
    precheckSignals: [],
    antiPatternRules: [...DEFAULT_ANTI_PATTERN_RULES],
  });
  assert.equal(passVerdict.quality, 'passed');
  assert.equal(passVerdict.overallScore, 90);
  assert.equal(passVerdict.humanSummary?.recommendedAction, 'PASS');
  assert.equal(passVerdict.humanSummary?.salesDemoReady, true);

  // R-FACT-01 critical veto forces desktop & mobile <= 55, failed, salesDemoReady=false, not PASS
  const factVeto = applyBoundedVerdictCaps({
    assessments: structuredClone(highAssessments),
    issues: [
      {
        severity: 'critical',
        ruleId: 'R-FACT-01',
        viewport: 'both',
        criterionId: 'brand-fit',
        title: '电话与企业名称虚构错误',
        detail: '展示电话与客户原站完全不符',
        section: '页脚联系区',
        fixInstruction: '替换为原站电话与律所全称',
        evidence: ['d.png'],
      },
    ],
    criteria,
    threshold: 80,
    coverage: { verified: ['首页'], unverified: [], outOfScope: [] },
    presetOutOfScope: [],
    humanSummary: {
      verdict: 'ready',
      recommendedAction: 'PASS',
      salesDemoReady: true,
      confidence: 'high',
      headline: '误判通过',
      highlights: [],
      topFixes: [],
    },
    precheckSignals: [],
    antiPatternRules: [...DEFAULT_ANTI_PATTERN_RULES],
  });
  assert.equal(factVeto.quality, 'failed');
  assert.ok((factVeto.scores.find(s => s.viewport === 'desktop')?.value ?? 100) <= 55);
  assert.ok((factVeto.scores.find(s => s.viewport === 'mobile')?.value ?? 100) <= 55);
  assert.ok((factVeto.overallScore ?? 100) <= 55);
  assert.equal(factVeto.humanSummary?.salesDemoReady, false);
  assert.notEqual(factVeto.humanSummary?.recommendedAction, 'PASS');

  // R-AESTHETIC-01 major caps desktop <= 74
  const aestheticCap = applyBoundedVerdictCaps({
    assessments: structuredClone(highAssessments),
    issues: [
      {
        severity: 'major',
        ruleId: 'R-AESTHETIC-01',
        viewport: 'desktop',
        criterionId: 'design-craft',
        title: 'AI 套壳渐变紫卡堆砌',
        detail: '全站均是霓虹渐变按钮配重阴影圆角白卡',
        evidence: ['d.png'],
      },
    ],
    criteria,
    threshold: 80,
    coverage: { verified: ['首页'], unverified: [], outOfScope: [] },
    presetOutOfScope: [],
    humanSummary: {
      verdict: 'needs-fixes',
      recommendedAction: 'REGENERATE',
      salesDemoReady: false,
      confidence: 'medium',
      headline: '存在廉价模板感',
      highlights: [],
      topFixes: ['重构视觉层级'],
    },
    precheckSignals: [],
    antiPatternRules: [...DEFAULT_ANTI_PATTERN_RULES],
  });
  assert.equal(aestheticCap.quality, 'failed');
  assert.ok((aestheticCap.assessments.find(a => a.criterionId === 'design-craft')?.score ?? 100) <= 74);
  assert.ok((aestheticCap.scores.find(s => s.viewport === 'desktop')?.value ?? 100) <= 78);
  assert.equal(aestheticCap.humanSummary?.recommendedAction, 'REGENERATE');
  assert.equal(aestheticCap.humanSummary?.salesDemoReady, false);
});

test('executeBoundedHomepageEvaluation captures best-effort role=content without blocking on content failure and maps sales-demo fields', async () => {
  const directory = mkdtempSync(resolve(tmpdir(), 'sales-demo-eval-'));
  const db = new Database(':memory:');
  const store = new AutomationStore(db);
  const vault = new Vault(resolve(directory, 'vault'));
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<html><body><h1>Target</h1></body></html>');
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const origin = `http://127.0.0.1:${addr.port}`;
  const envId = randomUUID();

  try {
    vault.update({
      ...vault.get(),
      threshold: 80,
      model: { endpoint: `${origin}/v1`, name: 'deepseek-flash-1017', apiKey: 'test-key' },
      environments: [{ id: envId, name: 'TestEnv', origin, apiOrigin: origin, token: 'test-token' }],
    });
    const settings = {
      ...structuredClone(defaultAutomationSettings),
      evaluationEndpoint: `${origin}/v1`,
      evaluationModel: 'deepseek-flash-1017',
    };
    vault.updateAutomation(settings);

    const rule = store.publish(SALES_DEMO_UPGRADE_RULE_PRESET);
    const resource = store.saveResource({
      name: 'Advocatuur Weiland',
      scenario: 'upgrade',
      contentUrl: 'https://old-weiland.test/',
      referenceUrl: 'https://studio-ref.test/',
      description: 'Dutch law firm upgrade demo',
      files: [],
      externalSource: 'test',
      externalId: 'weiland-1',
    });
    const site = {
      id: randomUUID(),
      resourceId: resource.id,
      versionId: store.versions(resource.id)[0].id,
      environmentId: envId,
      siteId: randomUUID(),
      name: 'advocatuur_weiland',
      url: origin,
      createdAt: Date.now(),
    };
    store.saveSite(site);

    const task = store.create(
      {
        resourceIds: [resource.id],
        kind: 'evaluation',
        scope: 'homepage',
        environmentId: envId,
        generatedSiteId: site.id,
        requirements: '',
        ruleId: rule.id,
      },
      settings,
    )[0];

    const capturedCalls: string[] = [];
    const openBrowser: typeof evaluationBrowser = async (_urls, work, _signal, initial, checkpoint) => {
      const files: MaterialFile[] = structuredClone(initial || []);
      return {
        artifacts: files,
        env: { EVALUATION_BROWSER_URL: 'mock', EVALUATION_BROWSER_TOKEN: 'mock' },
        capture: async (raw: unknown) => {
          const req = raw as { action: string; role: 'target' | 'reference' | 'content'; viewport: 'desktop' | 'mobile'; url?: string };
          capturedCalls.push(`${req.action}:${req.role}:${req.viewport}`);
          if (req.action === 'visual_precheck') {
            const vw = req.viewport === 'mobile' ? 390 : 1440;
            const vh = req.viewport === 'mobile' ? 844 : 900;
            const snapshot: RawViewportPrecheckSnapshot = {
              viewport: req.viewport,
              url: req.url || origin,
              viewportWidth: vw,
              viewportHeight: vh,
              documentHeight: 1600,
              scrollWidth: vw,
              horizontalOverflow: false,
              headerCoversH1: false,
              heroImageCount: 1,
              heroRealImageCount: 1,
              heroMaxImageArea: 250000,
              brokenImageCount: 0,
              svgCandidates: [],
              imageCandidates: [],
              orphanHeadings: [],
              templateResiduals: [],
            };
            return { snapshot, signals: evaluateVisualPrecheckSignals(snapshot) };
          }
          // Content mobile simulates network/anti-bot timeout — should NOT block overall evaluation!
          if (req.role === 'content' && req.viewport === 'mobile') {
            throw new Error('Original site timed out on mobile');
          }
          const vw = req.viewport === 'mobile' ? 390 : 1440;
          const vh = req.viewport === 'mobile' ? 844 : 900;
          const file = `${randomUUID()}.png`;
          const jsonFile = file.replace(/\.png$/, '.json');
          const pngBytes = makeUniquePng(`${req.role}:${req.viewport}`);
          const obs: ScreenshotReceipt & Record<string, unknown> = {
            action: 'take_page_screenshots',
            role: req.role,
            viewport: req.viewport,
            url: req.url || origin,
            title: req.role === 'content' ? 'Advocatuur Weiland Origineel' : 'Generated Site',
            text: req.role === 'content' ? 'Advocatuur Weiland Arbeidsrecht Utrecht +31 30 1234567' : 'New Site Text',
            capturedAt: Date.now(),
            file,
            position: {
              url: req.url || origin,
              scrollX: 0,
              scrollY: 0,
              documentHeight: vh,
              viewportWidth: vw,
              viewportHeight: vh,
              matches: 0,
              invalidSelector: false,
              visible: false,
              nestedScroll: false,
              horizontalOverflow: false,
              regionTop: 0,
              regionBottom: 0,
            },
            readiness: {
              settled: true,
              images: 1,
              pendingImages: 0,
              brokenImages: 0,
              runningAnimations: 0,
              fontsReady: true,
              stableForMs: 500,
            },
            settlement: { settled: true },
            capture: { id: randomUUID(), index: 1, scope: 'page', policy: 'viewport-evidence-pc1440-mobile390-v3' },
          };
          const obsBytes = Buffer.from(JSON.stringify(obs));
          writeFileSync(resolve(work, 'evidence', file), pngBytes);
          writeFileSync(resolve(work, 'evidence', jsonFile), obsBytes);
          files.push(
            {
              id: randomUUID(),
              name: file,
              type: 'image/png',
              size: pngBytes.length,
              sha256: createHash('sha256').update(pngBytes).digest('hex'),
              role: req.role,
              viewport: req.viewport,
              settled: true,
            },
            {
              id: randomUUID(),
              name: jsonFile,
              type: 'application/json',
              size: obsBytes.length,
              sha256: createHash('sha256').update(obsBytes).digest('hex'),
              role: req.role,
              viewport: req.viewport,
              settled: true,
            },
          );
          checkpoint?.(structuredClone(files));
          const receipt: PageScreenshotsReceipt = {
            action: 'take_page_screenshots',
            status: 'complete',
            screenshots: [obs],
            coverageComplete: true,
            nextStartY: null,
            nextSelectorIndex: null,
            gaps: [],
          };
          return receipt;
        },
        close: async () => {},
      };
    };

    const seenPrompts: string[] = [];
    const createClient = ((() => ({
      startThread: () => ({
        runStreamed: async (input: unknown[]) => {
          const text = (input[0] as { text: string }).text;
          seenPrompts.push(text);
          const workDir = resolve(directory, 'automation-runs', task.id);
          const manifest = JSON.parse(readFileSync(resolve(workDir, 'evidence-manifest.json'), 'utf8')) as MaterialFile[];
          const td = manifest.find(m => m.type === 'image/png' && m.role === 'target' && m.viewport === 'desktop')!.name;
          const rd = manifest.find(m => m.type === 'image/png' && m.role === 'reference' && m.viewport === 'desktop')!.name;
          const tm = manifest.find(m => m.type === 'image/png' && m.role === 'target' && m.viewport === 'mobile')!.name;
          const rm = manifest.find(m => m.type === 'image/png' && m.role === 'reference' && m.viewport === 'mobile')!.name;

          const reply = {
            summary: '新站整体专业，但首屏 CTA 对比度与客户案例板块可进一步优化。',
            assessments: [
              { criterionId: 'hero-impact', viewport: 'desktop', score: 86, reason: '首屏法律氛围到位', evidence: [td, rd], passed: true },
              { criterionId: 'design-craft', viewport: 'desktop', score: 84, reason: '排版克制', evidence: [td, rd], passed: true },
              { criterionId: 'brand-fit', viewport: 'desktop', score: 88, reason: '保留律所业务核心信息', evidence: [td, rd], passed: true },
              { criterionId: 'upgrade-value', viewport: 'desktop', score: 85, reason: '较旧站显著升级', evidence: [td, rd], passed: true },
              { criterionId: 'homepage-layout', viewport: 'desktop', score: 82, reason: '首屏与主体紧凑', evidence: [td, rd], passed: true },
              { criterionId: 'mobile-visual', viewport: 'mobile', score: 78, reason: '移动端底部留白略大', evidence: [tm, rm], passed: true },
            ],
            issues: [
              {
                severity: 'minor',
                ruleId: null,
                viewport: 'desktop',
                criterionId: 'hero-impact',
                title: '首屏主按钮视觉对比度偏弱',
                detail: '首屏右侧背景较亮，主按钮底色与文字对比度不足',
                section: 'Hero 首屏区',
                fixInstruction: '将主 CTA 按钮背景加深为 #0f172a 并确保文字白色清晰可见',
                evidence: [td],
              },
            ],
            coverage: { verified: ['桌面端与移动端首页'], unverified: [], outOfScope: [] },
            humanSummary: {
              verdict: 'needs-fixes',
              recommendedAction: 'REVISE',
              salesDemoReady: false,
              confidence: 'high',
              headline: '仅需微调首屏 CTA 即可作销售 Demo',
              highlights: ['精准保留律所 Utrecht 地址与劳动法业务'],
              topFixes: ['加深首屏主 CTA 背景对比度'],
              unverifiedNote: null,
            },
          };

          return {
            events: (async function* () {
              yield { type: 'thread.started', thread_id: randomUUID() };
              yield { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(reply) } };
              yield { type: 'turn.completed', usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 400 } };
            })(),
          };
        },
      }),
    })) as unknown) as typeof codexClient;

    await executeEvaluation(task, store, vault, directory, new AbortController().signal, {
      openBrowser,
      createClient,
    });

    assert.ok(capturedCalls.includes('take_page_screenshots:content:desktop'));
    assert.ok(capturedCalls.includes('take_page_screenshots:content:mobile'));
    assert.ok(seenPrompts.length >= 1);
    assert.match(seenPrompts[0], /Advocatuur Weiland Arbeidsrecht Utrecht/);
    assert.match(seenPrompts[0], /role=content/);

    const report = task.report as AutomationReport;
    assert.ok(report);
    // Single-batch run succeeded without treating content mobile failure as blocking unverified gap
    assert.equal(report.coverage.unverified.length, 0);
    // Overall weighted score: desktop avg ~85.56 * 0.9 + mobile 78 * 0.1 = 84.8
    assert.equal(typeof report.overallScore, 'number');
    assert.ok((report.overallScore ?? 0) > 84 && (report.overallScore ?? 0) < 85.2);
    assert.equal(report.issues[0].section, 'Hero 首屏区');
    assert.match(report.issues[0].fixInstruction || '', /#0f172a/);
    assert.equal(report.humanSummary?.recommendedAction, 'REVISE');
    assert.equal(report.humanSummary?.salesDemoReady, false);
    assert.equal(report.humanSummary?.confidence, 'high');
  } finally {
    await new Promise<void>(done => server.close(() => done()));
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('applyOptimizationAction regenerate creates clean fresh site when opted-in, promotes new site, and enforces maxRegenerates cap', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'regen-opt-'));
  const f = await createApp({ directory, startWorker: false, serveWeb: false });
  const store = f.automationStore;
  const settings = { ...structuredClone(defaultAutomationSettings), enabled: true, evaluationEndpoint: 'https://model.test/v1' };
  f.vault.updateAutomation(settings);

  try {
    const resource = store.saveResource({
      name: 'Client Site',
      scenario: 'upgrade',
      contentUrl: 'https://old-client.test',
      referenceUrl: '',
      description: 'Original business info',
      files: [],
      externalSource: 'test',
      externalId: 'client-1',
    });
    const site1 = {
      id: randomUUID(),
      resourceId: resource.id,
      versionId: store.versions(resource.id)[0].id,
      environmentId: randomUUID(),
      siteId: randomUUID(),
      name: 'Site1',
      url: 'https://site1.test',
      createdAt: Date.now(),
    };
    store.saveSite(site1);

    // Case 1: opt-in is false by default -> regenerate rejected
    const rootDisabled = store.create(
      {
        resourceIds: [resource.id],
        kind: 'generation',
        scope: 'homepage',
        environmentId: site1.environmentId,
        generatedSiteId: site1.id,
        requirements: '',
        optimization: { ...defaultOptimizationPolicy, maxRounds: 3 },
      },
      settings,
    )[0];
    rootDisabled.generation = { prepared: true, conversationId: randomUUID(), deliveryState: 'completed' };
    store.beginSiteChange(rootDisabled);
    rootDisabled.status = 'completed';
    rootDisabled.stopped = true;
    store.put(rootDisabled);
    const eval1 = store.ensureEvaluation(rootDisabled, settings);
    eval1.status = 'completed';
    eval1.stopped = true;
    eval1.report = {
      summary: 'bad',
      quality: 'failed',
      scores: [{ viewport: 'desktop', value: 50 }, { viewport: 'mobile', value: 50 }],
      overallScore: 50,
      assessments: [],
      issues: [],
      coverage: { verified: ['homepage'], unverified: [], outOfScope: [] },
      artifacts: [],
    };
    store.publishSiteReport(eval1);
    store.put(eval1);
    advanceOptimization(store.task(rootDisabled.id)!, store, settings);
    assert.throws(
      () =>
        applyOptimizationAction(
          store.task(rootDisabled.id)!,
          { action: 'regenerate', reason: '模板崩坏', evidence: ['obs-1'], message: '推翻重建' },
          store,
          settings,
        ),
      /未允许自动推翻重建/,
    );

    // Case 2: opt-in enabled with maxRegenerates=1 -> creates clean site, promotes site2, blocks 2nd regenerate
    const resource2 = store.saveResource({
      name: 'Client Site 2',
      scenario: 'upgrade',
      contentUrl: 'https://old-client2.test',
      referenceUrl: '',
      description: 'Original business info 2',
      files: [],
      externalSource: 'test',
      externalId: 'client-2',
    });
    const siteA = {
      id: randomUUID(),
      resourceId: resource2.id,
      versionId: store.versions(resource2.id)[0].id,
      environmentId: randomUUID(),
      siteId: randomUUID(),
      name: 'SiteA',
      url: 'https://sitea.test',
      createdAt: Date.now(),
    };
    store.saveSite(siteA);
    const root = store.create(
      {
        resourceIds: [resource2.id],
        kind: 'generation',
        scope: 'homepage',
        environmentId: siteA.environmentId,
        generatedSiteId: siteA.id,
        requirements: '',
        optimization: { ...defaultOptimizationPolicy, maxRounds: 3, autoRegenerateOnReject: true, maxRegenerates: 1 },
      },
      settings,
    )[0];
    root.generation = { prepared: true, conversationId: randomUUID(), deliveryState: 'completed' };
    store.beginSiteChange(root);
    root.status = 'completed';
    root.stopped = true;
    store.put(root);
    const evalA = store.ensureEvaluation(root, settings);
    evalA.status = 'completed';
    evalA.stopped = true;
    evalA.report = {
      summary: 'bad layout',
      quality: 'failed',
      scores: [{ viewport: 'desktop', value: 52 }, { viewport: 'mobile', value: 54 }],
      overallScore: 52.2,
      assessments: [],
      issues: [],
      coverage: { verified: ['homepage'], unverified: [], outOfScope: [] },
      artifacts: [],
    };
    store.publishSiteReport(evalA);
    store.put(evalA);

    advanceOptimization(store.task(root.id)!, store, settings);
    applyOptimizationAction(
      store.task(root.id)!,
      { action: 'regenerate', reason: '整体廉价模板感严重', evidence: ['obs-1'], message: '使用高级定制排版重构' },
      store,
      settings,
    );

    const updatedRoot = store.task(root.id)!;
    assert.equal(updatedRoot.optimization?.regenerateCount, 1);
    assert.equal(updatedRoot.optimization?.rounds.length, 2);
    assert.equal(updatedRoot.optimization?.rounds[1].mode, 'regenerate');
    const childGen = store.task(updatedRoot.optimization!.rounds[1].generationTaskId)!;
    assert.equal(childGen.generatedSiteId, null);
    assert.equal(childGen.generation?.conversationId, undefined);
    assert.match(childGen.message, /第 1 轮推翻重建/);

    // Child finishes with brand-new siteB -> advanceOptimization promotes siteB onto root and creates evaluation on siteB
    const siteB = {
      id: randomUUID(),
      resourceId: resource2.id,
      versionId: store.versions(resource2.id)[0].id,
      environmentId: siteA.environmentId,
      siteId: randomUUID(),
      name: 'SiteB',
      url: 'https://siteb.test',
      createdAt: Date.now(),
    };
    store.saveSite(siteB);
    childGen.generatedSiteId = siteB.id;
    childGen.siteUrl = siteB.url;
    childGen.status = 'completed';
    childGen.stopped = true;
    store.beginSiteChange(childGen);
    store.put(childGen);

    advanceOptimization(store.task(root.id)!, store, settings);
    const rootAfterPromote = store.task(root.id)!;
    assert.equal(rootAfterPromote.generatedSiteId, siteB.id);
    assert.equal(rootAfterPromote.siteUrl, siteB.url);
    const evalB = store.task(rootAfterPromote.optimization!.activeTaskId)!;
    assert.equal(evalB.generatedSiteId, siteB.id);

    // If evalB also fails, second regenerate attempt is blocked by maxRegenerates=1
    evalB.status = 'completed';
    evalB.stopped = true;
    evalB.report = {
      summary: 'still needs minor polish',
      quality: 'failed',
      scores: [{ viewport: 'desktop', value: 68 }, { viewport: 'mobile', value: 70 }],
      overallScore: 68.2,
      assessments: [],
      issues: [],
      coverage: { verified: ['homepage'], unverified: [], outOfScope: [] },
      artifacts: [],
    };
    store.publishSiteReport(evalB);
    store.put(evalB);
    advanceOptimization(store.task(root.id)!, store, settings);
    assert.throws(
      () =>
        applyOptimizationAction(
          store.task(root.id)!,
          { action: 'regenerate', reason: '想再重建', evidence: ['obs-2'], message: '再次重建' },
          store,
          settings,
        ),
      /已达到最大重建次数上限/,
    );
  } finally {
    await f.app.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
