import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { FeishuOAuthManualResumeRequest as Request } from 'claude-to-im/host';
import { writeUtf8TextAtomic } from './atomic-text-file.js';
import { runRuntimeProcess } from './runtime-process.js';

type Kind = 'document' | 'shared_cli';
type Phase = 'waiting' | 'ready' | 'claimed' | 'handed_off' | 'blocked' | 'expired' | 'cancelled' | 'unknown';
type Reason = 'authorization_failed' | 'device_session_lost' | 'admission_changed' | 'interrupted' | 'unreadable' | 'offline' | 'replay_blocked';
type Entry = {
  id: string; kind: Kind; audience: string; source: string; phase: Phase; reason?: Reason;
  expires: number; payload?: string; updated: number;
};
type Dispatch = (request: Request, claim: () => boolean) => Promise<'offline' | 'blocked' | 'handed_off'>;
type Codec = (operation: 'Protect' | 'Unprotect', input: string, entropy: string) => Promise<string>;
const digest = (...fields: unknown[]) => crypto.createHash('sha256').update(JSON.stringify(fields)).digest('hex');
const audience = (r: Pick<Request, 'chatId' | 'userId'>) => digest('feishu', r.chatId, r.userId);
const pending = (entry: Entry) => entry.phase === 'waiting' || entry.phase === 'ready';

export function describeFeishuContinuations(items: ReturnType<FeishuAuthorizationContinuations['status']>): string {
  const labels: Record<Phase, string> = {
    waiting: '等待本人授权；可用 /authcancel 取消', ready: '已授权，等待连接或会话空闲后续办',
    claimed: '已交回执行，请等待原任务结果', handed_off: '已交回原会话，执行和投递结果请看原任务回执',
    blocked: '身份、授权或工作区复核未通过，请核对后重新发起', expired: '授权已过期，请重新发起',
    cancelled: '已取消，不会续办', unknown: '执行中断，结果未知；请先核对已有结果，不会自动重跑',
  };
  return items.map(item => [
    new Date(item.updated).toISOString().slice(0, 16) + ' UTC',
    item.kind === 'document' ? '云文档' : '本机 CLI',
    item.reason === 'device_session_lost' ? '设备授权被重启中断，请重新发起' : labels[item.phase],
  ].join(' · ')).join('\n') || '没有可查询的授权续办记录。';
}

// stdin only. Never put a resumable message, token or device code on the command line.
export const protectFeishuContinuation: Codec = async (operation, input, entropy) => {
  if (process.platform !== 'win32') throw new Error('authorization_protection_unavailable');
  const script = [
    "$ErrorActionPreference='Stop'",
    '$OutputEncoding=[Console]::InputEncoding=[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false,$true)',
    'Add-Type -AssemblyName System.Security',
    '$data=[Convert]::FromBase64String([Console]::In.ReadToEnd())',
    '$salt=[Text.Encoding]::UTF8.GetBytes("' + entropy + '")',
    '$result=[Security.Cryptography.ProtectedData]::' + operation + '($data,$salt,[Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Console]::Out.Write([Convert]::ToBase64String($result))',
  ].join(';');
  if (!/^[a-f0-9]{64}$/.test(entropy) || !['Protect', 'Unprotect'].includes(operation)) throw new Error('invalid_protection_request');
  const stdinBytes = Buffer.from(operation === 'Protect' ? Buffer.from(input).toString('base64') : input);
  try {
    const result = await runRuntimeProcess({
      executable: path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      cwd: process.cwd(), timeoutMs: 10000, maxOutputBytes: 512 * 1024, stdinBytes,
    });
    if (result.exitCode || !result.stdout || Buffer.from(result.stdout, 'base64').toString('base64') !== result.stdout)
      throw new Error('authorization_protection_failed');
    return operation === 'Protect' ? result.stdout : new TextDecoder('utf8', { fatal: true }).decode(Buffer.from(result.stdout, 'base64'));
  } finally { stdinBytes.fill(0); }
};

/** Single daemon owner. All state changes are synchronous CAS between awaits, including the pre-dispatch barrier. */
export class FeishuAuthorizationContinuations {
  private entries: Entry[] = [];
  private draining = false;
  private stopped = false;
  constructor(private readonly file: string, private readonly dispatch: Dispatch,
    private readonly codec: Codec = protectFeishuContinuation, private readonly now = Date.now) {
    if (fs.existsSync(file)) {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 16 * 1024 * 1024) throw new Error('invalid_authorization_store');
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (data?.protocol !== 'feishu-continuations/v1' || !Array.isArray(data.items) || data.items.length > 512
        || data.items.some((row: Entry) => !row || !/^[a-f0-9]{64}$/.test(row.id) || !Number.isFinite(row.expires)
          || !['document', 'shared_cli'].includes(row.kind) || !Number.isFinite(row.updated)
          || !['waiting','ready','claimed','handed_off','blocked','expired','cancelled','unknown'].includes(row.phase)
          || (pending(row) && typeof row.payload !== 'string'))
        || new Set(data.items.map((row: Entry) => row.id)).size !== data.items.length) throw new Error('invalid_authorization_store');
      this.entries = data.items;
      for (const item of this.entries) {
        if (item.phase === 'claimed') this.finish(item, 'unknown', 'interrupted');
        if (item.kind === 'shared_cli' && item.phase === 'waiting') this.finish(item, 'blocked', 'device_session_lost');
      }
    }
  }

  private save(rows: Entry[]) {
    const serialized = JSON.stringify({ protocol: 'feishu-continuations/v1', items: rows });
    if (Buffer.byteLength(serialized) > 16 * 1024 * 1024) throw new Error('authorization_store_full');
    writeUtf8TextAtomic(this.file, serialized);
    this.entries = rows;
  }
  private finish(row: Entry, phase: Phase, reason?: Reason) {
    const next = { ...row, phase, reason, updated: this.now() };
    if (!pending(next)) delete next.payload;
    this.save(this.entries.map(item => item === row ? next : item));
  }
  private expire() {
    for (const item of this.entries) if (pending(item) && this.now() >= item.expires) this.finish(item, 'expired');
  }
  private entropy(id: string) { return digest('feishu-continuations/v1', this.file, id); }

  async stage(kind: Kind, request: Request, expires: number): Promise<Request> {
    if (request.channelType !== 'feishu' || request.chatType !== 'p2p' || !request.userId || !request.messageId
      || !request.chatId || !request.sessionId || !request.bindingId || !request.text.trim() || !request.requesterRole
      || !Number.isFinite(expires) || expires <= this.now() || Buffer.byteLength(request.text) > 128 * 1024
      || (kind === 'shared_cli' && request.requesterRole !== 'owner')) throw new Error('invalid_authorization_request');
    // Construct an explicit allowlist: CLI challenge, device code and OAuth callback are never serialized.
    const body: Request = {
      channelType: 'feishu', chatType: 'p2p', chatId: request.chatId, userId: request.userId, messageId: request.messageId,
      text: request.text, bindingId: request.bindingId, sessionId: request.sessionId, requesterRole: request.requesterRole,
      workingDirectory: request.workingDirectory || '', resumeKind: kind,
    };
    const id = digest(kind, audience(body), body.messageId, body.sessionId, body.bindingId);
    const payload = await this.codec('Protect', JSON.stringify({ id, expires, body }), this.entropy(id));
    this.expire();
    const existing = this.entries.find(row => row.id === id);
    if (existing && existing.phase !== 'waiting') throw new Error('authorization_already_settled');
    if (!existing) {
      const rows = this.entries.filter(row => pending(row) || row.phase === 'claimed' || row.updated > this.now() - 86400000);
      if (rows.length >= 512) throw new Error('authorization_store_full');
      this.save([...rows, { id, kind, audience: audience(body), source: digest(body.chatId, body.messageId),
        phase: 'waiting', expires, payload, updated: this.now() }]);
    }
    return { text: 'protected:' + id, channelType: 'feishu', chatId: body.chatId, userId: body.userId,
      messageId: body.messageId, continuationId: id };
  }

  waiting(kind: Kind, request: Request): boolean {
    return !!request.continuationId && request.text === 'protected:' + request.continuationId
      && this.entries.some(row => row.id === request.continuationId && row.phase === 'waiting'
        && row.kind === kind && row.audience === audience(request) && row.expires > this.now());
  }

  authorize(kind: Kind, requests: Request[], userId: string, chatId: string, success: boolean): number {
    this.expire();
    const permitted = new Set(requests.filter(r => r.userId === userId && r.chatId === chatId && r.channelType === 'feishu'
      && r.continuationId && r.text === 'protected:' + r.continuationId).map(r => r.continuationId));
    const selected = this.entries.filter(row => row.phase === 'waiting' && row.kind === kind
      && row.audience === audience({ userId, chatId }) && permitted.has(row.id));
    if (selected.length) this.save(this.entries.map(row => !selected.includes(row) ? row : success
      ? { ...row, phase: 'ready', updated: this.now() }
      : { ...row, phase: 'blocked', reason: 'authorization_failed', payload: undefined, updated: this.now() }));
    return selected.length;
  }

  cancel(input: { chatId: string; userId?: string; messageId?: string }): number {
    const rows = this.entries.filter(row => pending(row) && (input.messageId
      ? row.source === digest(input.chatId, input.messageId)
      : !!input.userId && row.audience === audience(input)));
    for (const row of rows) this.finish(row, 'cancelled');
    return rows.length;
  }

  status(input: { chatId: string; userId?: string }) {
    this.expire();
    return this.entries.filter(row => row.audience === audience(input)).slice(-5)
      .map(({ phase, reason, kind, updated }) => ({ phase, reason, kind, updated }));
  }
  stop() { this.stopped = true; }

  async drain(): Promise<void> {
    if (this.stopped || this.draining) return;
    this.draining = true;
    try {
      this.expire();
      for (const row of this.entries) {
        if (this.stopped || row.phase !== 'ready' || !this.entries.includes(row)) continue;
        let request: Request;
        try {
          const item = JSON.parse(await this.codec('Unprotect', row.payload!, this.entropy(row.id)));
          request = item.body;
          if (item.id !== row.id || item.expires !== row.expires || request.resumeKind !== row.kind
            || audience(request) !== row.audience || digest(request.chatId, request.messageId) !== row.source)
            throw new Error('authorization_binding_changed');
        } catch { if (this.entries.includes(row)) this.finish(row, 'blocked', 'unreadable'); continue; }
        if (this.stopped || !this.entries.includes(row)) continue;
        let claimed = false;
        try {
          const result = await this.dispatch(request, () => {
            if (this.stopped || !this.entries.includes(row) || this.now() >= row.expires) return false;
            this.finish(row, 'claimed');
            claimed = true;
            return true;
          });
          const current = this.entries.find(item => item.id === row.id)!;
          if (claimed) this.finish(current, result === 'handed_off' ? 'handed_off' : 'unknown');
          else if (current === row && !this.stopped) {
            if (this.now() >= row.expires) this.finish(row, 'expired');
            else if (result === 'offline') {
              if (row.reason !== 'offline') this.finish(row, 'ready', 'offline');
            } else this.finish(row, 'blocked', 'admission_changed');
          }
        } catch {
          const current = this.entries.find(item => item.id === row.id)!;
          if (claimed) this.finish(current, 'unknown', 'interrupted');
          else if (current === row) this.finish(row, 'blocked', 'admission_changed');
        }
      }
    } finally { this.draining = false; }
  }
}
