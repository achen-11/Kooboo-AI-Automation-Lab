import { z } from 'zod';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Vault } from '../lib/vault.js';
import {
  defaultAgySettings,
  resolveEvaluationModel,
  type AgyAuthMode,
  type EvaluationBackend,
} from '../../shared/automation.js';
import { codexClient } from './evaluator.js';
import { agyClient } from './agy-client.js';

// Same validated PNG used by the existing model probe; actual pixels are sent to the model.
const image = 'iVBORw0KGgoAAAANSUhEUgAAAKAAAABQCAIAAAARP+ljAAAAxklEQVR42u3RMQ0AAAzDsPIn3ZHYV0shEDlNphrbbQADBgwYMGDAgAEDBgwYMGDAgAEDBgwYMGDAgAEDBgwYMGDAgAEDBgwYMGDAgAEDBgwYMGDAgAEDBgwYMGDAgAEDBgwYMGDAgAEDBgwYMGDAgAEDBgwYMGDAgAEDBgwYMGDAgAEDBgwYMGDAgAEDBgwYMGDAgAEDBgwYMGDAgAEDBgwYMGDAgAEDBgwYMGDAgAEDBgwYMGDAgAEDBgwYMGDAgAEDBvzVASYy0OCwGZT6AAAAAElFTkSuQmCC';

export interface ModelProbeOverride {
  backend?: EvaluationBackend;
  authMode?: AgyAuthMode;
  model?: string;
  effort?: string;
  baseUrl?: string;
  binaryPath?: string;
}

function readToolMatchedFile(item: { type: string; tool?: string; status?: string; arguments?: unknown }, targetPath: string, fileName: string): boolean {
  if (item.type !== 'mcp_tool_call' || item.tool !== 'read_file' || item.status !== 'completed') return false;
  const args = (item.arguments && typeof item.arguments === 'object') ? (item.arguments as Record<string, unknown>) : undefined;
  const rawPath = typeof args?.Path === 'string' ? args.Path : typeof args?.path === 'string' ? args.path : '';
  if (!rawPath) return false;
  return resolve(rawPath) === resolve(targetPath) || rawPath.endsWith(`/${fileName}`) || rawPath.endsWith(`\\${fileName}`);
}

export async function probeEvaluationModel(
  vault: Vault,
  directory: string,
  override?: ModelProbeOverride,
) {
  const started = Date.now();
  const work = resolve(directory, 'model-probes', randomUUID());
  mkdirSync(work, { recursive: true, mode: 0o700 });
  const receipt = randomUUID();
  const receiptPath = resolve(work, 'receipt.txt');
  const samplePath = resolve(work, 'sample.png');
  writeFileSync(receiptPath, receipt, { mode: 0o600 });
  writeFileSync(samplePath, Buffer.from(image, 'base64'), { mode: 0o600 });

  const settings = vault.automation();
  const resolved = resolveEvaluationModel(settings, vault.get().model.endpoint);
  const backend: EvaluationBackend = override?.backend ?? resolved.backend;
  const schema = z.object({ leftColor: z.string(), rightColor: z.string(), receipt: z.string() }).strict();

  try {
    if (backend === 'agy') {
      const authMode: AgyAuthMode = override?.authMode ?? resolved.authMode ?? settings.agy?.authMode ?? 'oauth';
      const model = override?.model?.trim() || (resolved.backend === 'agy' ? resolved.name : settings.agy?.model) || defaultAgySettings.model;
      const effort = override?.effort ?? settings.agy?.effort ?? '';
      const client = agyClient(vault, directory, {}, undefined, undefined, {
        authMode,
        model,
        effort,
        baseUrl: override?.baseUrl,
        binaryPath: override?.binaryPath,
      });
      const thread = client.startThread({
        model,
        workingDirectory: work,
        skipGitRepoCheck: true,
        sandboxMode: 'read-only',
        networkAccessEnabled: false,
        approvalPolicy: 'never',
        webSearchMode: 'disabled',
      });
      const turn = await thread.run(
        [
          {
            type: 'text',
            text: 'Use read_file to inspect sample.png and receipt.txt in the workspace. Report the English color name of each half of sample.png (leftColor, rightColor) and the exact content of receipt.txt (receipt). Do not guess or infer.',
          },
          { type: 'local_image', path: samplePath },
        ],
        { signal: AbortSignal.timeout(120000), outputSchema: z.toJSONSchema(schema) },
      );
      const result = schema.parse(JSON.parse(turn.finalResponse));
      const readSample = turn.items.some(item => readToolMatchedFile(item, samplePath, 'sample.png'));
      const readReceipt = turn.items.some(item => readToolMatchedFile(item, receiptPath, 'receipt.txt'));
      if (
        result.leftColor.toLowerCase() !== 'red'
        || result.rightColor.toLowerCase() !== 'blue'
        || result.receipt !== receipt
        || !readSample
        || !readReceipt
      ) {
        throw new Error('agy 图片识别或实际工具读取未通过');
      }
      return { ok: true, backend: 'agy' as const, authMode, model, vision: true, tools: true, latencyMs: Date.now() - started };
    }

    const model = override?.model?.trim() || settings.evaluationModel;
    const codexOnlyModel = resolved.backend === 'codex'
      ? undefined
      : { name: model, endpoint: settings.evaluationEndpoint || vault.get().model.endpoint, backend: 'codex' as const };
    const thread = codexClient(vault, directory, {}, codexOnlyModel).startThread({
      model,
      workingDirectory: work,
      skipGitRepoCheck: true,
      sandboxMode: 'read-only',
      approvalPolicy: 'never',
      webSearchMode: 'disabled',
    });
    const turn = await thread.run(
      [
        {
          type: 'text',
          text: 'Inspect the actual attached image and report the color of each half using English color names. Use a tool to read receipt.txt and return its exact content. Do not infer the receipt.',
        },
        { type: 'local_image', path: samplePath },
      ],
      { signal: AbortSignal.timeout(120000), outputSchema: z.toJSONSchema(schema) },
    );
    const result = schema.parse(JSON.parse(turn.finalResponse));
    if (
      result.leftColor.toLowerCase() !== 'red'
      || result.rightColor.toLowerCase() !== 'blue'
      || result.receipt !== receipt
      || !turn.items.some(item => item.type === 'command_execution' && item.status === 'completed')
    ) {
      throw new Error('Codex 图片识别或实际工具读取未通过');
    }
    return { ok: true, backend: 'codex' as const, model, vision: true, tools: true, latencyMs: Date.now() - started };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export async function probeCodex(vault: Vault, directory: string) {
  return probeEvaluationModel(vault, directory);
}
