import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Config } from './config.js';
import { DSH_ENDPOINT, type DshGrant } from './deepseek.js';
import { deepSeekDesktopCommand } from './deepseek-harness-layout.js';
import { getLocalRouterMode } from './local-llm-router.js';
import { runDeepSeekDesktopCli, RuntimeProcessError } from './runtime-process.js';
import { parseStrictJsonObjectText } from './strict-json-record.js';
import { beginModelCall, type FinishModelCall } from './turn-model-usage.js';

export function deepSeekHarnessAvailable(): boolean {
  try { deepSeekDesktopCommand(); return true; } catch { return false; }
}

/** Compose an empty DSH profile explicitly. The stock headless bundle would
 * include native shell, filesystem, skills and subagents. No tool producer,
 * inherited profile, persistent session, retry plugin or account store here.
 * Suite's TurnToolExecutor is the sole authority for acting on a plan. */
export function deepSeekHarnessProfile(model: string): string {
  if (!['deepseek-flash', 'deepseek-v4-pro'].includes(model))
    throw new Error('未执行：请核对 DeepSeek Harness 的模型设置。');
  const plugin = (id: string, config?: object) => ({
    id: id.replace('/', '-'), name: '@deepseek-ai/dsh-' + id, config,
  });
  const rows = [
    { id: 'timer', name: '@deepseek-ai/cordis-plugin-timer' },
    plugin('llm'), plugin('session'), plugin('agent'),
    plugin('agent-default-model', { provider: 'deepseek-official', model }),
    plugin('jobs-local'), plugin('session-projection'),
    plugin('system-prompt', { includeRuntimeContext: false, includeHarnessIdentity: false, personaPrefix: '' }),
    plugin('tools'), plugin('tool-executor-native'), plugin('agent-loop', { agents: [] }),
    plugin('llm-deepseek-api-key', {
      apiKeyEnv: 'DEEPSEEK_API_KEY', baseURL: DSH_ENDPOINT.replace(/\/v1\/messages$/u, ''),
      // A single text model, not the auto-discovered catalog (no /models or Files requests).
      models: [{ id: model, inputModalities: ['text'] }], maxTokens: 8192,
      retryPolicy: { mode: 'normal', maxRetries: 0 },
    }),
    plugin('headless/startup'),
  ];
  return ['- insert:', ...rows.map(row => '    - ' + JSON.stringify(row)),
    '    - id: headless-runner',
    "      name: '@deepseek-ai/dsh-headless'",
    '      inject: [headlessStartup]',
    '      config:',
    '        task: !!js ctx.headlessStartup.task',
    '        json: !!js ctx.headlessStartup.json', ''].join('\n');
}

function verify(value: unknown): asserts value {
  if (!value) throw new Error('dsh_unconfirmed');
}
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Only a single, completed headless turn may become model text. DSH emits
 * bounded preview events (possibly truncated) and a lossless final frame. */
export function parseDeepSeekHarnessReply(stdout: string, cwd: string) {
  const lines = stdout.trimEnd().split(/\r?\n/u);
  verify(lines.length >= 7 && lines.length <= 32768);
  const events = lines.map(line => parseStrictJsonObjectText(line, 16));
  const [session, turn, step] = events;
  const [endStep, endTurn, final] = events.slice(-3);
  verify(session.type === 'session' && session.cwd === cwd && !session.truncated
    && typeof session.sessionId === 'string' && /^session-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(session.sessionId)
    && turn.type === 'status' && turn.phase === 'turn_start' && turn.turn === 1
    && step.type === 'status' && step.phase === 'step_start' && step.turn === 1 && step.step === 1
    && endStep.type === 'status' && endStep.phase === 'step_end' && endStep.turn === 1 && endStep.step === 1
    && endTurn.type === 'status' && endTurn.phase === 'turn_end' && endTurn.turn === 1
    && record(endTurn.reason) && endTurn.reason.kind === 'completed'
    && final.type === 'final' && final.sessionId === session.sessionId && !final.truncated
    && record(final.reason) && final.reason.kind === 'completed'
    && typeof final.text === 'string' && final.text.trim() && Buffer.from(final.text).toString() === final.text);
  const blocks = events.slice(3, -3);
  verify(blocks.every(e => (e.type === 'text' || e.type === 'thinking') && typeof e.text === 'string'
    && (e.truncated === undefined || e.truncated === true)
    && Object.keys(e).every(k => k === 'type' || k === 'text' || k === 'truncated')));
  const text = blocks.filter(e => e.type === 'text');
  verify(text.length);
  let cursor = 0;
  for (const block of text) {
    const preview = block.text as string;
    verify(final.text.startsWith(preview, cursor));
    cursor += preview.length;
    if (block.truncated) {
      verify(Buffer.byteLength(preview) >= 8189 && Buffer.byteLength(preview) <= 8192 && cursor < final.text.length);
      break;
    }
  }
  verify(text.some(e => e.truncated) || cursor === final.text.length);
  const fields = {
    inputTokens: 'input_tokens', outputTokens: 'output_tokens', totalTokens: 'total_tokens',
    cacheReadTokens: 'cache_read_input_tokens', cacheWriteTokens: 'cache_creation_input_tokens',
  } as const;
  const usage: Partial<Record<typeof fields[keyof typeof fields], number>> = {};
  if (endStep.usage !== undefined) {
    verify(record(endStep.usage));
    for (const [name, target] of Object.entries(fields)) {
      const count = endStep.usage[name];
      if (count === undefined) continue;
      verify(typeof count === 'number' && Number.isSafeInteger(count) && count >= 0);
      usage[target] = count;
    }
  }
  return { text: final.text, usage: Object.keys(usage).length ? usage : undefined };
}

export async function completeDeepSeekHarness(config: Config, grant: DshGrant,
  input: { prompt: string; signal?: AbortSignal; timeoutMs: number }) {
  const { prompt, signal, timeoutMs } = input;
  if (signal?.aborted) throw new RuntimeProcessError('cancelled');
  if (getLocalRouterMode(config) === 'local_only') throw new Error('未执行：仅本机模式不允许 DeepSeek Harness 访问官方模型。');
  if (!prompt.trim() || Buffer.byteLength(prompt) > 512 * 1024 || Buffer.from(prompt).toString() !== prompt)
    throw new Error('未执行：DeepSeek Harness 输入为空、编码有误或超过 512 KiB。');
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new RuntimeProcessError('timeout');
  deepSeekDesktopCommand();
  const patch = deepSeekHarnessProfile(grant.model);
  const auth = grant.authorize(DSH_ENDPOINT);
  if (!/^Bearer sk-[A-Za-z0-9_-]{12,240}$/u.test(auth)) throw new Error('未执行：请核对本执行器的模型授权。');
  let cwd: string | undefined, created: fs.BigIntStats | undefined;
  let finish: FinishModelCall | undefined;
  try {
    cwd = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'cti-dsh-'));
    created = fs.lstatSync(cwd, { bigint: true });
    const profile = path.join(cwd, 'profiles', 'cti');
    fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
    const manifest = { name: 'dsh-profile-cti', private: true, dsh: { profile: { bundles: [] } } };
    fs.writeFileSync(path.join(profile, 'package.json'), JSON.stringify(manifest), { flag: 'wx', mode: 0o600 });
    fs.writeFileSync(path.join(profile, 'cordis.patch.yml'), patch, { flag: 'wx', mode: 0o600 });
    finish = beginModelCall('deepseek-harness', grant.model);
    const result = await runDeepSeekDesktopCli({
      cwd, signal, timeoutMs, stdinBytes: Buffer.from(prompt), apiKey: auth.slice('Bearer '.length),
    });
    verify(!signal?.aborted && result.exitCode === 0);
    const reply = parseDeepSeekHarnessReply(result.stdout, cwd);
    verify(!grant.containsKey(reply.text));
    finish('succeeded', reply.usage);
    return reply;
  } catch (error) {
    if (error instanceof RuntimeProcessError) throw error;
    if (signal?.aborted) throw new RuntimeProcessError('cancelled');
    throw new Error('DeepSeek Harness 未返回可核验的完整回合，请检查执行器安装和模型授权。');
  } finally {
    finish?.(signal?.aborted ? 'cancelled' : 'failed');
    if (cwd && created) {
      try {
        const current = fs.lstatSync(cwd, { bigint: true });
        verify(current.isDirectory() && !current.isSymbolicLink() && current.dev === created.dev
          && current.ino === created.ino && current.birthtimeNs === created.birthtimeNs
          && !path.relative(cwd, fs.realpathSync.native(cwd)));
        fs.rmSync(cwd, { recursive: true, maxRetries: 3, retryDelay: 50 });
      } catch { throw new RuntimeProcessError('cleanup_failed'); }
    }
  }
}
