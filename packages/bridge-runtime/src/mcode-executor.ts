import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BridgeStore, StreamChatParams } from 'claude-to-im/host';
import type { Config } from './config.js';
import { buildRuntimeProcessEnvironment, runRuntimeProcess } from './runtime-process.js';
import { parseStrictJsonObjectText, parseStrictJsonRecord } from './strict-json-record.js';
import { sseEvent } from './sse-utils.js';

export const isMcodePath = (file?: string): boolean => !!file && /^(?:mcode\.cmd|cli\.js)$/i.test(path.basename(file));
function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('mcode_unconfirmed');
}
function fileInfo(file: string) {
  check(path.isAbsolute(file) && !file.startsWith('\\\\') && !file.startsWith('//'));
  const stat = fs.lstatSync(file);
  check(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && !path.relative(file, fs.realpathSync.native(file)));
  for (let dir = path.dirname(file); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    const part = fs.lstatSync(dir);
    check(part.isDirectory() && !part.isSymbolicLink());
  }
  return stat;
}
function read(file: string, max: number) {
  check(fileInfo(file).size <= max);
  const bytes = fs.readFileSync(file);
  check(bytes.length <= max);
  return bytes;
}

/** Never execute or parse the cmd stub. Use only the official local npm/release layout. */
export function resolveMcodeEntry(file: string): string {
  check(isMcodePath(file));
  fileInfo(file);
  let dir = path.dirname(file);
  if (path.basename(file).toLowerCase() === 'mcode.cmd') {
    const marker = path.join(dir, 'current');
    if (fs.lstatSync(marker, { throwIfNoEntry: false })) {
      const release = new TextDecoder('utf-8', { fatal: true }).decode(read(marker, 256)).trim();
      check(/^[A-Za-z0-9][A-Za-z0-9._-]{0,126}(?<!\.)$/u.test(release));
      dir = path.join(dir, 'releases', release);
    }
    dir = path.join(dir, 'node_modules', '@minimax-ai', 'code');
  }
  const entry = path.join(dir, 'cli.js');
  fileInfo(entry);
  const pkg = parseStrictJsonRecord(read(path.join(dir, 'package.json'), 262144));
  const bin = (pkg.bin as { mcode?: string } | undefined)?.mcode;
  check(pkg.name === '@minimax-ai/code' && typeof pkg.version === 'string'
    && /^0\.8\.(?:0|[1-9]\d*)$/u.test(pkg.version) && (bin === './cli.js' || bin === 'cli.js'));
  return entry;
}

type Row = Record<string, unknown>;
function object(value: unknown): value is Row { return !!value && typeof value === 'object' && !Array.isArray(value); }
const ids = ['runId', 'sessionId', 'turnId'] as const;
const usageKeys = {
  inputTokens: 'input_tokens', outputTokens: 'output_tokens', cacheReadTokens: 'cache_read_input_tokens',
  cacheWriteTokens: 'cache_creation_input_tokens',
};

/** Versioned MCode headless JSONL. Ignore reasoning and never project an unverified partial answer. */
export function parseMcodeReply(stdout: string) {
  const lines = stdout.trimEnd().split(/\r?\n/u);
  check(lines.length >= 5 && lines.length <= 32768);
  const expected = ['exec.started', 'session.started', 'turn.started'];
  let start: Row | undefined, terminal: Row | undefined, replaced = false;
  for (const [index, line] of lines.entries()) {
    const row = parseStrictJsonObjectText(line, 24);
    start ??= row;
    check(row.schemaVersion === 1 && row.sequence === index + 1 && Number.isSafeInteger(row.timestampMs)
      && ids.every(k => typeof row[k] === 'string' && row[k].trim() && row[k] === start?.[k]));
    if (index < expected.length) { check(row.type === expected[index]); continue; }
    if (row.type === 'turn.completed') { check(!terminal); terminal = row; continue; }
    if (row.type === 'model.replaced') { check(terminal && !replaced); replaced = true; continue; }
    if (row.type !== 'exec.completed') {
      check(!terminal && ['item.started', 'item.updated', 'item.completed'].includes(String(row.type))
        && object(row.item) && (row.item.type === 'reasoning' || row.item.type === 'agent_message')
        && typeof row.item.id === 'string' && row.item.id && !('toolCall' in row.item));
      continue;
    }
    const r = row.result;
    check(index === lines.length - 1 && terminal && object(r) && r.schemaVersion === 1 && r.type === 'exec.result'
      && ids.every(k => r[k] === row[k]) && r.status === 'succeeded' && !('error' in r)
      && typeof r.output === 'string' && r.output.trim() && Buffer.from(r.output).toString() === r.output
      && !/cti-|<at\b|!\[.*?\]\(/iu.test(r.output));
    const usage: Record<string, number> = {};
    if (r.usage !== undefined && !r.usageIncomplete && r.usageSource !== 'unavailable') {
      check(object(r.usage));
      for (const [key, field] of Object.entries(usageKeys)) {
        const value = r.usage[key];
        if (value === undefined) continue;
        check(typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
        usage[field] = value;
      }
    }
    return { text: r.output, usage: Object.keys(usage).length ? usage : undefined };
  }
  throw new Error('mcode_missing_result');
}

/** MCode 0.8's lightweight mode has no tools; its normal unattended mode can
 * auto-approve requests and is deliberately not an alternate dispatch path. */
export async function runMcodeText(
  config: Config, store: Pick<BridgeStore, 'getChannelBinding'>, params: StreamChatParams,
  submit: () => void, output: { enqueue(event: string): void },
): Promise<void> {
  const { sourceChannelType, sourceChatId, sourceUserId, sourceMessageId, prompt, executionRequirement: requirement } = params;
  const binding = sourceChatId && store.getChannelBinding('feishu', sourceChatId);
  if (!config.pinnedHarness || config.defaultExecutorId !== 'mavis-agent' || !config.mavisEnabled
      || !isMcodePath(config.mavisCliPath) || sourceChannelType !== 'feishu'
      || !/^ou_[A-Za-z0-9_-]{1,120}$/u.test(sourceUserId || '') || !/^om_[A-Za-z0-9_-]{1,120}$/u.test(sourceMessageId || '')
      || !binding || !binding.active || binding.channelType !== 'feishu' || binding.chatId !== sourceChatId
      || !['p2p', 'group'].includes(binding.chatType || '') || binding.codepilotSessionId !== params.sessionId) {
    output.enqueue(sseEvent('error', '未执行：MiniMax Code 需要当前机器人已绑定的飞书会话。'));
    return;
  }
  if (params.interactionMode === 'classifier' || (params.interactionMode === 'response_only' && !params.standaloneAdvice)
      || params.cloudDocumentEvidence || params.groupTextOnly || params.files?.length || params.noEvidenceRetryAttempted
      || params.responseSchema || (requirement && (requirement.kind !== 'none' || requirement.requiredToolFamilies.length))
      || (params.workspacePlan?.primaryWorkspace.accessMode === 'read_write' && requirement?.kind !== 'none')
      || params.workspacePlan?.temporaryMounts.length || !prompt.trim() || Buffer.byteLength(prompt) > 64 * 1024
      || /\0|(?:^|\s)(?:[a-z]:[\\/]|\\\\|file:\/\/)|(?:api[_-]?key|app[_-]?secret|access[_-]?token|authorization)\s*[:=]|-----BEGIN [\w ]*PRIVATE KEY/iu.test(prompt)) {
    output.enqueue(sseEvent('error', '未执行：MiniMax Code 轻量模式仅支持本次纯文字提问。需要工具、文件或上下文时请使用已配置的 Codex。'));
    return;
  }
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (!(major === 22 && minor >= 19 || major >= 24 && major < 27)) {
    output.enqueue(sseEvent('error', '未执行：MiniMax Code 需要 Node.js 22.19 以上的 22.x，或 24 至 26。'));
    return;
  }
  const entry = resolveMcodeEntry(config.mavisCliPath!);
  const env: Record<string, string> = { MCODE_DISABLE_TELEMETRY: '1', DO_NOT_TRACK: '1' };
  for (const [key, value] of Object.entries(buildRuntimeProcessEnvironment())) {
    if (value && /^[A-Z_][A-Z0-9_]*$/i.test(key) && !/^CTI_/i.test(key)) env[key] = value;
  }
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-mcode-'));
  const signal = params.abortController?.signal;
  try {
    signal?.throwIfAborted();
    submit();
    const result = await runRuntimeProcess({
      executable: process.execPath, cwd, signal, inheritEnvironment: false, env, stdinBytes: Buffer.from(prompt),
      args: [entry, 'exec', '--mode', 'lightweight', '--input', '-', '--output-format', 'stream-json', '--cwd', cwd, '--max-steps', '1'],
      timeoutMs: config.mavisHardTimeoutMs ?? 120_000, maxOutputBytes: 4 * 1024 * 1024,
    });
    signal?.throwIfAborted();
    check(result.exitCode === 0);
    const answer = parseMcodeReply(result.stdout);
    // A fixed text envelope also prevents implicit media discovery from the bare answer.
    const json = JSON.stringify({ kind: 'text', text: answer.text, images: [], files: [], reply_mode: 'markdown' });
    output.enqueue(sseEvent('text', '\x60\x60\x60cti-final\n' + json.replaceAll('\x60', '\\u0060') + '\n\x60\x60\x60'));
    output.enqueue(sseEvent('result', { usage: answer.usage }));
  } finally {
    try { fs.rmdirSync(cwd); } catch { /* Never recursively clean up unexpected CLI files. */ }
  }
}
