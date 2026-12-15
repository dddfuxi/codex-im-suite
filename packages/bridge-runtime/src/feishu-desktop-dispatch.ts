import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { FeishuDesktopProgress } from 'claude-to-im/host';
import { trackDesktopBoard } from './feishu-desktop-board.js';
import { safeFeishuPrivateText } from './feishu-private-text.js';
import { JsonFileRepository } from './json-file-repository.js';
import { parseStrictJsonObjectText } from './strict-json-record.js';

export interface FeishuDesktopDispatchConfig {
  schema: 'feishu-desktop-dispatch/v1';
  enabled: true;
  enabledAt: number;
  ownerSha256: string;
  chatSha256: string;
  notificationSha256: string;
  threadId: string;
  codexPath?: string;
  codexSha256?: string;
}

export interface DesktopView {
  progress: FeishuDesktopProgress;
  board?: string;
  previousProof?: string;
  recordProof(proof: string): void;
}
/** No arbitrary destination, command, turn or model selection is exposed to Feishu. */
export interface FeishuDesktopTransport {
  createThread(input: { workingDirectory: string; text: string }, stillAllowed: () => boolean, view?: DesktopView): Promise<string>;
  projectText(input: { threadId: string; workingDirectory: string; text: string },
    stillAllowed: (rotate?: boolean) => boolean, view?: DesktopView): Promise<void | { kind: 'continued'; threadId: string }>;
  wakeLinkedThread?(input: { threadId: string }): Promise<void>;
}

export interface FeishuDesktopObservation {
  userId: string;
  chatId: string;
  sessionId: string;
  messageId: string;
  replyToMessageId?: string;
  receivedAt: number;
  text: string;
  workingDirectory: string;
}

interface Binding { bindingSha256: string; threadId: string }
// This cursor links the latest *verified* desktop turn to a display scope.
// Execution sessions, tools and model history are deliberately not reused here.
interface Cursor extends Binding { scope: string; proof: string; seal: string }
function cursorDigest({ scope, bindingSha256, threadId, proof }: Omit<Cursor, 'seal'>) {
  return digest(JSON.stringify([scope, bindingSha256, threadId, proof]));
}
interface Receipt {
  bindingSha256: string;
  messageSha256: string;
  receivedAt: number;
  threadId?: string;
  status: 'linked' | 'projected' | 'pending' | 'unknown' | 'filtered';
  wake?: 'pending' | 'accepted' | 'unknown';
}
interface State {
  schema: 'feishu-desktop-receipts/v1';
  bindings: Binding[];
  receipts: Receipt[];
}

const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
const fingerprint = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const threadId = (value: unknown): value is string => typeof value === 'string'
  && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(value);
const timestamp = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const validId = (value: unknown): value is string => typeof value === 'string' && /^[^\s\p{Cc}\p{Cf}]{1,256}$/u.test(value);
const only = (record: object, keys: string[]) => Object.keys(record).every(key => keys.includes(key));
const maxAge = 24 * 60 * 60 * 1000;
const maxReceipts = 2048;
const maxBindings = 256;
// Preserve the v1 schema, old associations and their original receipt fingerprints. An
// older daemon can still validate the entire ledger and use the initial inbox on rollback.
const successor = (binding: Binding) => digest(JSON.stringify(['desktop-continuation/v1', binding.bindingSha256, binding.threadId]));
function currentInbox(bindings: Binding[], first: string) {
  const byKey = new Map(bindings.map(row => [row.bindingSha256, row]));
  let current = byKey.get(first);
  for (let hops = 0; current; hops++) {
    if (hops >= bindings.length) throw new Error('invalid_chain');
    const next = byKey.get(successor(current));
    if (!next) break;
    current = next;
  }
  return current;
}
const canonical = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value;
const localAbsolute = (value: unknown): value is string => typeof value === 'string' && value.trim() === value
  && path.isAbsolute(value) && !/[\p{Cc}\p{Cf}]/u.test(value) && !value.split(/[\\/]/u).includes('..')
  && (process.platform !== 'win32' || (/^[a-z]:[\\/]/iu.test(value) && !value.slice(2).includes(':')));

function directory(value: string): string {
  if (!localAbsolute(value)) throw new Error('invalid_directory');
  const target = path.resolve(value);
  const real = fs.realpathSync.native(target);
  const stat = fs.lstatSync(target);
  if (!stat.isDirectory() || stat.isSymbolicLink() || canonical(target) !== canonical(real)) throw new Error('invalid_directory');
  return real;
}

function readRecord(file: string, limit: number): Record<string, unknown> | undefined {
  const before = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!before) return undefined;
  if (!before.isFile() || before.nlink !== 1 || before.size > limit) throw new Error('invalid_file');
  const fd = fs.openSync(file, 'r');
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== before.dev || stat.ino !== before.ino || stat.size !== before.size)
      throw new Error('changed_file');
    const buffer = Buffer.alloc(stat.size + 1);
    if (fs.readSync(fd, buffer, 0, buffer.length, 0) !== stat.size) throw new Error('changed_file');
    return parseStrictJsonObjectText(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, stat.size)), 3);
  } finally { fs.closeSync(fd); }
}

/** Missing, disabled or ambiguous opt-in is never repaired or inferred from user traffic. */
export function readFeishuDesktopDispatchConfig(home: string): FeishuDesktopDispatchConfig | undefined {
  try {
    const value = readRecord(path.join(directory(home), 'feishu-desktop-dispatch.json'), 16 * 1024);
    if (!value || value.schema !== 'feishu-desktop-dispatch/v1' || value.enabled !== true || !timestamp(value.enabledAt)
      || !fingerprint(value.ownerSha256) || !fingerprint(value.chatSha256) || !fingerprint(value.notificationSha256)
      || !threadId(value.threadId) || !only(value, ['schema', 'enabled', 'enabledAt', 'ownerSha256', 'chatSha256',
        'notificationSha256', 'threadId', 'codexPath', 'codexSha256'])) return;
    if (('codexPath' in value || 'codexSha256' in value)
      && (!localAbsolute(value.codexPath) || !fingerprint(value.codexSha256))) return;
    return value as unknown as FeishuDesktopDispatchConfig;
  } catch { return; }
}

function validState(state: State): boolean {
  if (!only(state, ['schema', 'bindings', 'receipts']) || state.schema !== 'feishu-desktop-receipts/v1'
    || !Array.isArray(state.bindings) || state.bindings.length > maxBindings || !Array.isArray(state.receipts)
    || state.receipts.length > maxReceipts) return false;
  const bindings = new Map<string, string>();
  const threads = new Set<string>();
  for (const row of state.bindings) {
    if (!row || !only(row, ['bindingSha256', 'threadId']) || !fingerprint(row.bindingSha256)
      || !threadId(row.threadId) || bindings.has(row.bindingSha256) || threads.has(row.threadId)) return false;
    bindings.set(row.bindingSha256, row.threadId);
    threads.add(row.threadId);
  }
  const messages = new Set<string>();
  for (const row of state.receipts) {
    if (!row || !only(row, ['bindingSha256', 'messageSha256', 'status', 'receivedAt', 'threadId', 'wake'])
      || !fingerprint(row.messageSha256) || !fingerprint(row.bindingSha256) || messages.has(row.messageSha256)
      || !timestamp(row.receivedAt) || !['linked', 'projected', 'pending', 'unknown', 'filtered'].includes(row.status)
      || (row.threadId !== undefined && !threadId(row.threadId))
      || (row.wake !== undefined && (row.status !== 'linked' || !['pending', 'accepted', 'unknown'].includes(row.wake)))) return false;
    if (row.status === 'linked' ? !row.threadId || threads.has(row.threadId)
      : row.threadId ? bindings.get(row.bindingSha256) !== row.threadId : row.status === 'projected') return false;
    messages.add(row.messageSha256);
  }
  return true;
}

// One daemon owns a state root. Serialize through the transport ack, including multiple observers
// in that daemon. JsonFileRepository independently rejects concurrent changes to the durable claim.
const queues = new Map<string, Promise<void>>();

export class FeishuDesktopDispatch {
  constructor(private readonly options: { home: string; transport: FeishuDesktopTransport; now?: () => number }) {}

  observe(input: FeishuDesktopObservation, progress?: FeishuDesktopProgress): Promise<void> {
    // Keep only the allowlisted fields while waiting for an earlier transport call.
    const { userId, chatId, sessionId, messageId, replyToMessageId, receivedAt, workingDirectory } = input;
    const event = { userId, chatId, sessionId, messageId, replyToMessageId, receivedAt, workingDirectory,
      text: safeFeishuPrivateText(input.text) ?? '' };
    const key = canonical(path.resolve(this.options.home));
    const task = (queues.get(key) ?? Promise.resolve()).then(() => this.dispatch(event, progress))
      .catch(() => { throw new Error('feishu_desktop_dispatch_unavailable'); });
    const tail = task.catch(() => {}).finally(() => { if (queues.get(key) === tail) queues.delete(key); });
    queues.set(key, tail);
    return task;
  }

  private async dispatch(input: FeishuDesktopObservation, progress?: FeishuDesktopProgress): Promise<void> {
    const { home, transport } = this.options;
    const config = readFeishuDesktopDispatchConfig(home);
    const now = (this.options.now ?? Date.now)();
    if (!config || !timestamp(now) || config.enabledAt > now || !timestamp(input.receivedAt)
      || input.receivedAt < Math.max(config.enabledAt, now - maxAge) || input.receivedAt > now + 60_000
      || ![input.userId, input.chatId, input.sessionId, input.messageId].every(validId)
      || (input.replyToMessageId !== undefined && !validId(input.replyToMessageId))
      || digest(input.userId) !== config.ownerSha256 || digest(input.chatId) !== config.chatSha256) return;
    let workingDirectory: string;
    try { workingDirectory = directory(input.workingDirectory); } catch { return; }
    const linked = !!input.replyToMessageId && digest(input.replyToMessageId) === config.notificationSha256;
    const text = input.text;
    const messageSha256 = digest(input.messageId);
    const legacyKey = digest(JSON.stringify([config.ownerSha256, config.chatSha256, input.sessionId, canonical(workingDirectory)]));
    const scope = digest(JSON.stringify(['desktop-workspace/v1', config.ownerSha256, config.chatSha256, canonical(workingDirectory)]));
    const root = path.join(directory(home), 'feishu-desktop-dispatch');
    try { fs.mkdirSync(root, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    const file = path.join(directory(root), 'state.json');
    const before = readRecord(file, 1024 * 1024);
    const repo = new JsonFileRepository();
    const state = repo.read<State>(file, { schema: 'feishu-desktop-receipts/v1', bindings: [], receipts: [] },
      () => !!before);
    if (!validState(state) || (before && JSON.stringify(before) !== JSON.stringify(state))
      || state.bindings.some(row => row.threadId === config.threadId)) throw new Error('invalid_state');
    state.receipts = state.receipts.filter(row => row.receivedAt >= now - maxAge);
    if (state.receipts.some(row => row.messageSha256 === messageSha256)) return;
    if (state.receipts.length >= maxReceipts) throw new Error('full');
    const live = () => (!progress || progress.isCurrent()) && directory(workingDirectory) === workingDirectory
      && directory(root) === path.dirname(file)
      && JSON.stringify(readFeishuDesktopDispatchConfig(home)) === JSON.stringify(config);
    if (!live()) return;
    const cursorPath = path.join(root, 'inbox-' + scope + '.json');
    const readCursor = () => readRecord(cursorPath, 2048);
    const saved = progress && !linked && text ? readCursor() : undefined;
    const cursor = saved ? repo.read<Cursor>(cursorPath, {} as Cursor) : undefined;
    const primary = progress && !linked && text ? currentInbox(state.bindings, scope) : undefined;
    if (primary && primary.threadId !== cursor?.threadId) throw new Error('missing_inbox_cursor');
    if (cursor && (!only(cursor, ['scope', 'proof', 'bindingSha256', 'threadId', 'seal']) || cursor.scope !== scope
      || !fingerprint(cursor.proof) || !fingerprint(cursor.bindingSha256) || !threadId(cursor.threadId)
      || cursor.seal !== cursorDigest(cursor) || JSON.stringify(cursor) !== JSON.stringify(saved))) throw new Error('invalid_inbox_cursor');
    const binding = cursor ? currentInbox(state.bindings, cursor.bindingSha256)
      : (progress && currentInbox(state.bindings, scope)) || currentInbox(state.bindings, legacyKey);
    if (cursor && (binding?.threadId !== cursor.threadId || binding.bindingSha256 !== cursor.bindingSha256))
      throw new Error('changed_inbox_cursor');
    const bindingSha256 = binding?.bindingSha256 ?? (progress ? scope : legacyKey);
    const receipt: Receipt = { bindingSha256, messageSha256, receivedAt: input.receivedAt,
      status: linked ? 'linked' : text ? 'pending' : 'filtered' };
    const save = () => {
      if (directory(root) !== path.dirname(file) || !validState(state)) throw new Error('invalid_state');
      repo.write(file, state);
    };
    state.receipts.push(receipt);
    if (linked) {
      receipt.threadId = config.threadId;
      if (text && transport.wakeLinkedThread) receipt.wake = 'pending';
      save();
      if (receipt.wake && transport.wakeLinkedThread) {
        try { await transport.wakeLinkedThread({ threadId: config.threadId }); receipt.wake = 'accepted'; }
        catch { receipt.wake = 'unknown'; }
        save();
      }
      return;
    }
    if (!text) { save(); return; }
    if (!binding && state.bindings.length >= maxBindings) throw new Error('full');
    if (binding) receipt.threadId = binding.threadId;
    save(); // An interrupted call leaves a durable, non-replayable pending receipt.
    let proof: string | undefined;
    const view: DesktopView | undefined = progress ? {
      progress, previousProof: cursor?.proof,
      board: trackDesktopBoard(root, scope, progress, live),
      recordProof(value) {
        if (proof || !fingerprint(value)) throw new Error('invalid_inbox_proof');
        proof = value;
      },
    } : undefined;
    let rotationAllowed = false;
    const stillAllowed = (rotate = false) => {
      // Only an old, fixed-notice inbox may migrate once when held by Desktop.
      const allowed = (!rotate || (!!binding && !cursor && state.bindings.length < maxBindings
          && (!progress || binding.bindingSha256 !== scope))) && live()
        && (!progress || JSON.stringify(readCursor()) === JSON.stringify(saved))
        && JSON.stringify(readRecord(file, 1024 * 1024)) === JSON.stringify(state);
      if (rotate) rotationAllowed = allowed;
      return allowed;
    };
    try {
      const continuation = binding
        ? await transport.projectText({ threadId: binding.threadId, workingDirectory, text }, stillAllowed, view) : undefined;
      if (!binding || continuation !== undefined) {
        if (binding && (!rotationAllowed || continuation?.kind !== 'continued')) throw new Error('invalid_continuation');
        const id = binding ? continuation?.threadId : await transport.createThread({ workingDirectory, text }, stillAllowed, view);
        if (!threadId(id) || id === config.threadId || state.bindings.some(row => row.threadId === id)
          || state.receipts.some(row => row.status === 'linked' && row.threadId === id)) throw new Error('invalid_destination');
        if (binding) receipt.bindingSha256 = progress ? scope : successor(binding);
        state.bindings.push({ bindingSha256: receipt.bindingSha256, threadId: id });
        receipt.threadId = id;
      }
      if (progress && (!proof || !receipt.threadId || !live())) throw new Error('missing_inbox_proof');
      receipt.status = 'projected';
    } catch { receipt.status = 'unknown'; }
    save();
    if (progress && receipt.status === 'projected' && proof && live()) {
      const next = { scope, bindingSha256: receipt.bindingSha256, threadId: receipt.threadId!, proof };
      repo.write(cursorPath, { ...next, seal: cursorDigest(next) });
    }
  }
}
