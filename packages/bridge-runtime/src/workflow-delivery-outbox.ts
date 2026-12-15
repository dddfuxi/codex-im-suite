import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { PreparedReplyDelivery, ReplyDeliveryJournal } from 'claude-to-im/host';
import type { SendResult } from 'claude-to-im/channel';
import type { WorkflowDeliveryStateContract } from '@codex-im-suite/contracts';
import { buildFeishuDocumentRecoveryMessage, isFeishuCreatedDocumentReceipt } from 'claude-to-im/policy';
import { CTI_HOME } from './config.js';
import { JsonFileRepository } from './json-file-repository.js';
import { getWorkspacePathError, type WorkspacePathAccess } from './workspace-path-access.js';
import { assertUnredirectedPath } from './artifacts/isolation-lease.js';
import { ARTIFACT_DENIED_BASENAMES } from './artifacts/artifact-store.js';

type Part = { status: 'pending' | 'sending' | 'sent' | 'unknown'; sha256?: string; receipt?: { messageId?: string; cardId?: string } };
type Effect = { status: 'sending' | 'done' | 'unknown'; value?: unknown; valueHash?: string };
type DocumentRecovery = { plan: PreparedReplyDelivery; planHash: string; parts: Record<string, Part> };
type PartialArtifactBinding = { text: string; replyToMessageId: string; files: Array<{ filePath: string; sha256: string }> };
interface DeliveryRecord {
  protocol: 'workflow-delivery/v1' | 'workflow-delivery/v2' | 'workflow-delivery/v3';
  runId: string;
  sessionId: string;
  channelType: string;
  chatId: string;
  result: string;
  resultHash: string;
  attempts: number;
  plan?: PreparedReplyDelivery;
  planHash?: string;
  parts: Record<string, Part>;
  requiresPreparedPlan?: boolean;
  effects?: Record<string, Effect>;
  documentRecovery?: DocumentRecovery;
}
const hash = (value: string | Buffer) => crypto.createHash('sha256').update(value).digest('hex');
export const hashWorkflowResult = (text: string): string => hash(text);
function fail(): never { throw new Error('workflow_delivery_state_invalid'); }

export function bindPartialArtifactResult(binding: PartialArtifactBinding): string { return JSON.stringify(binding); }

function readPartialArtifactResult(result: string): PartialArtifactBinding | undefined {
  try {
    const binding = JSON.parse(result) as PartialArtifactBinding;
    if (!binding || typeof binding.text !== 'string' || !binding.text || binding.text.length > 300
      || typeof binding.replyToMessageId !== 'string' || !binding.replyToMessageId || binding.replyToMessageId.length > 256
      || !Array.isArray(binding.files) || binding.files.length < 1 || binding.files.length > 12
      || binding.files.some((item) => !item || typeof item.filePath !== 'string' || !path.isAbsolute(item.filePath)
        || !/^[a-f0-9]{64}$/u.test(item.sha256))) return undefined;
    return binding;
  } catch { return undefined; }
}

function validPlan(plan: PreparedReplyDelivery, planHash: string | undefined, parts: Record<string, Part>): boolean {
  if (!plan || typeof plan.text !== 'string' || !['plain', 'Markdown', 'HTML'].includes(plan.parseMode || '')
    || (plan.textTransport !== undefined && plan.textTransport !== 'response')
    || (plan.verifiedMediaAction !== undefined && (plan.verifiedMediaAction.kind !== 'sticker'
      || typeof plan.verifiedMediaAction.key !== 'string' || !plan.verifiedMediaAction.key
      || plan.verifiedMediaAction.provenance !== 'turn_attached_model_selection'))
    || !Array.isArray(plan.images) || !Array.isArray(plan.files)
    || [...plan.images, ...plan.files].some((item) => typeof item !== 'string' || !path.isAbsolute(item))
    || hash(JSON.stringify(plan)) !== planHash || !parts || typeof parts !== 'object' || Array.isArray(parts)) return false;
  const ids = ['text', ...plan.images.map((_, i) => `image:${i}`), ...plan.files.map((_, i) => `file:${i}`)];
  return ids.length === Object.keys(parts).length && ids.every((id) => {
    const part = parts[id];
    return part && ['pending', 'sending', 'sent', 'unknown'].includes(part.status)
      && (id === 'text' || /^[a-f0-9]{64}$/u.test(part.sha256 || ''));
  });
}

function validRecord(value: unknown): value is DeliveryRecord {
  if (!value || typeof value !== 'object') return false;
  const record = value as DeliveryRecord;
  if (!['workflow-delivery/v1', 'workflow-delivery/v2', 'workflow-delivery/v3'].includes(record.protocol) || typeof record.result !== 'string'
    || hash(record.result) !== record.resultHash || !Number.isSafeInteger(record.attempts) || record.attempts < 0
    || !record.parts || typeof record.parts !== 'object' || Array.isArray(record.parts)) return false;
  // Security-bearing semantics cannot be hidden in v1 fields that an older reader ignores.
  if (record.protocol === 'workflow-delivery/v1' && (record.requiresPreparedPlan !== undefined || record.effects !== undefined || record.documentRecovery !== undefined
    || record.plan?.textTransport !== undefined || record.plan?.verifiedMediaAction !== undefined)) return false;
  if (record.requiresPreparedPlan !== undefined && record.requiresPreparedPlan !== true) return false;
  if (record.protocol === 'workflow-delivery/v3') {
    const binding = readPartialArtifactResult(record.result);
    if (!binding || record.requiresPreparedPlan !== true || record.channelType !== 'feishu' || record.documentRecovery !== undefined
      || Object.keys(record.effects || {}).some((key) => !key.startsWith('artifact:upload:'))
      || (record.plan && (record.plan.text !== binding.text || record.plan.parseMode !== 'plain' || record.plan.replyToMessageId !== binding.replyToMessageId
        || record.plan.textTransport !== undefined || record.plan.mentions !== undefined || record.plan.feishuCardJson !== undefined
        || record.plan.verifiedMediaAction !== undefined || !Array.isArray(record.plan.images) || record.plan.images.length !== 0
        || !Array.isArray(record.plan.files) || binding.files.length !== record.plan.files.length
        || new Set(record.plan.files).size !== record.plan.files.length || binding.files.some((file, index) =>
          record.plan?.files[index] !== file.filePath || record.parts[`file:${index}`]?.sha256 !== file.sha256)))) return false;
  }
  if (record.effects !== undefined && (!record.effects || typeof record.effects !== 'object' || Array.isArray(record.effects)
    || Object.entries(record.effects).some(([name, effect]) => (!['document:create', 'document:guide'].includes(name) && !/^artifact:upload:\d+$/u.test(name))
      || !effect || !['sending', 'done', 'unknown'].includes(effect.status)
      || (effect.status === 'done' && (effect.value === undefined || hash(JSON.stringify(effect.value)) !== effect.valueHash))))) return false;
  const recovery = record.documentRecovery;
  if (recovery !== undefined && (!recovery || record.channelType !== 'feishu' || record.requiresPreparedPlan !== true
    || !validPlan(recovery.plan, recovery.planHash, recovery.parts) || recovery.plan.text !== ''
    || recovery.plan.parseMode !== 'plain' || recovery.plan.mentions !== undefined || recovery.plan.feishuCardJson !== undefined
    || recovery.plan.verifiedMediaAction !== undefined || Object.values(recovery.parts).some((part) => part.status !== 'pending'))) return false;
  if (!record.plan) return Object.keys(record.parts).length === 0 && !record.planHash;
  return validPlan(record.plan, record.planHash, record.parts);
}

/** Bodies and paths stay in Runtime. An existing result can never trigger Agent replay. */
export function openWorkflowDeliveryOutbox(options: {
  runId: string; sessionId: string; channelType: string; chatId: string; resultHash: string;
  result?: string;
  requiresPreparedPlan?: boolean;
  kind?: 'partial_artifacts';
  access: WorkspacePathAccess;
  managedAccess?: WorkspacePathAccess;
  getExpectedManagedHash?: (file: string) => string | undefined;
  allowUnknown?: boolean;
  signal?: AbortSignal;
  onState: (summary: WorkflowDeliveryStateContract) => void;
}) {
  const directory = path.join(process.env.CTI_HOME?.trim() || CTI_HOME, 'runtime', 'workflow-delivery');
  // Reject redirected runtime storage; never accept a path supplied by a model/client.
  const access = { allowedRoots: [process.env.CTI_HOME?.trim() || CTI_HOME] };
  if (getWorkspacePathError(directory, access, true)) fail();
  const file = path.join(directory, `${hash(options.runId)}.json`);
  const repository = new JsonFileRepository();
  let record = repository.read<DeliveryRecord | null>(file, null, validRecord);
  if (!record) {
    if (options.result === undefined || hash(options.result) !== options.resultHash
      || Buffer.byteLength(options.result, 'utf8') > 4 * 1024 * 1024
      || (options.kind && (!options.requiresPreparedPlan || !options.managedAccess))) fail();
    record = {
      protocol: options.kind ? 'workflow-delivery/v3' : options.requiresPreparedPlan ? 'workflow-delivery/v2' : 'workflow-delivery/v1', runId: options.runId, sessionId: options.sessionId,
      channelType: options.channelType, chatId: options.chatId,
      result: options.result, resultHash: options.resultHash, attempts: 0, parts: {},
      ...(options.requiresPreparedPlan ? { requiresPreparedPlan: true } : {}),
    };
    if (!validRecord(record)) fail();
    repository.write(file, record);
  }
  if (record.runId !== options.runId || record.sessionId !== options.sessionId
    || record.channelType !== options.channelType || record.chatId !== options.chatId
    || record.resultHash !== options.resultHash || (record.protocol === 'workflow-delivery/v3') !== (options.kind === 'partial_artifacts')) fail();
  let state: DeliveryRecord = record;
  let busy = false;
  let preparing = false;
  const snapshot = (): WorkflowDeliveryStateContract => {
    const parts = Object.values(state.parts);
    const sentParts = parts.filter((part) => part.status === 'sent').length;
    return { resultHash: state.resultHash, attempts: state.attempts, sentParts, totalParts: parts.length,
      ...(state.protocol === 'workflow-delivery/v3' ? { kind: 'partial_artifacts' as const } : {}),
      status: parts.some((part) => part.status === 'sending' || part.status === 'unknown')
        || Object.values(state.effects || {}).some((effect) => effect.status !== 'done') ? 'unknown'
        : parts.length && sentParts === parts.length ? 'succeeded' : 'pending' };
  };
  const save = (next: DeliveryRecord) => {
    if (next.protocol === 'workflow-delivery/v3' && !validRecord(next)) fail();
    repository.write(file, next);
    state = next;
    options.onState(snapshot());
  };
  const checkSignal = () => { if (options.signal?.aborted) throw new Error('workflow_delivery_cancelled'); };
  const partial = record.protocol === 'workflow-delivery/v3';
  const partialBinding = partial ? readPartialArtifactResult(record.result) : undefined;
  const withProtectedNames = (access: WorkspacePathAccess): WorkspacePathAccess => ({ ...access,
    deniedBasenames: new Set([...ARTIFACT_DENIED_BASENAMES, ...(access.deniedBasenames || [])]) });
  const ordinaryAccess = withProtectedNames(options.access);
  const managedAccess = options.managedAccess && withProtectedNames(options.managedAccess);
  const fileHash = async (filePath: string): Promise<string> => {
    try {
      const allowedManaged = managedAccess && !getWorkspacePathError(filePath, managedAccess);
      if (!allowedManaged && (partial || getWorkspacePathError(filePath, ordinaryAccess))) fail();
      assertUnredirectedPath(filePath);
      const stat = fs.lstatSync(filePath);
      if (!stat.isFile() || stat.nlink !== 1) fail();
      const expected = allowedManaged ? options.getExpectedManagedHash?.(filePath) : undefined;
      const digest = crypto.createHash('sha256');
      // Large artifacts must not be loaded wholesale or block cancellation while hashing.
      for await (const chunk of fs.createReadStream(filePath, { signal: options.signal })) {
        checkSignal(); digest.update(chunk);
      }
      checkSignal();
      const sha256 = digest.digest('hex');
      if (expected !== undefined && expected !== sha256) fail();
      return sha256;
    } catch { checkSignal(); return fail(); }
  };
  const journal: ReplyDeliveryJournal = {
    async inspectPendingAttachments(inspect) {
      checkSignal();
      if (!state.plan || busy || preparing) fail();
      const files: string[] = [];
      for (const [kind, paths] of [['image', state.plan.images], ['file', state.plan.files]] as const) {
        for (const [index, filePath] of paths.entries()) {
          const part = state.parts[`${kind}:${index}`];
          if (part.status === 'sent') continue;
          if ((part.status === 'sending' || part.status === 'unknown') && !options.allowUnknown) {
            throw new Error('workflow_delivery_outcome_unknown');
          }
          if (await fileHash(filePath) !== part.sha256) fail();
          files.push(filePath);
        }
      }
      checkSignal();
      await inspect(Array.from(new Set(files)));
      checkSignal();
    },
    async prepareDocumentRecovery(plan) {
      checkSignal();
      if (partial || state.channelType !== 'feishu' || !state.requiresPreparedPlan || state.plan || state.effects?.['document:create']) fail();
      const template: PreparedReplyDelivery = {
        text: '', textTransport: 'response', parseMode: 'plain', replyToMessageId: plan.replyToMessageId,
        images: [...plan.images], files: [...plan.files],
      };
      const parts: Record<string, Part> = { text: { status: 'pending' } };
      for (const [kind, paths] of [['image', template.images], ['file', template.files]] as const) {
        for (const [index, filePath] of paths.entries()) parts[`${kind}:${index}`] = { status: 'pending', sha256: await fileHash(filePath) };
      }
      const recovery = { plan: template, planHash: hash(JSON.stringify(template)), parts };
      if (state.documentRecovery && JSON.stringify(state.documentRecovery) !== JSON.stringify(recovery)) fail();
      checkSignal();
      save({ ...state, protocol: 'workflow-delivery/v2', documentRecovery: recovery });
    },
    async guardEffect(name, perform) {
      checkSignal();
      if (partial && !name.startsWith('artifact:upload:')) fail();
      const previous = state.effects?.[name];
      if (previous?.status === 'done') return structuredClone(previous.value) as Awaited<ReturnType<typeof perform>>;
      if (previous) throw new Error('workflow_delivery_effect_requires_reconciliation');
      save({ ...state, protocol: partial ? 'workflow-delivery/v3' : 'workflow-delivery/v2', effects: { ...state.effects, [name]: { status: 'sending' } } });
      checkSignal();
      let result: Awaited<ReturnType<typeof perform>>;
      try {
        result = await perform();
        const serialized = JSON.stringify(result);
        if (!serialized || Buffer.byteLength(serialized, 'utf8') > 1024 * 1024) fail();
        save({ ...state, effects: { ...state.effects,
          [name]: { status: 'done', value: JSON.parse(serialized), valueHash: hash(serialized) },
        } });
      } catch (error) {
        // A persisted success must survive a later summary failure or cancellation.
        if (state.effects?.[name]?.status !== 'done') save({ ...state, effects: { ...state.effects, [name]: { status: 'unknown' } } });
        throw error;
      }
      checkSignal();
      return result;
    },
    async prepare(plan) {
      checkSignal();
      if (state.plan) {
        if (hash(JSON.stringify(plan)) !== state.planHash) fail();
        return;
      }
      if (preparing) fail();
      if (partial && (!partialBinding || plan.files.length !== partialBinding.files.length)) fail();
      preparing = true;
      try {
        const parts: Record<string, Part> = { text: { status: 'pending' } };
        for (const [kind, paths] of [['image', plan.images], ['file', plan.files]] as const) {
          for (const [index, filePath] of paths.entries()) {
            const sha256 = await fileHash(filePath);
            if (partial) {
              const original = partialBinding?.files[index];
              if (kind !== 'file' || original?.filePath !== filePath || original.sha256 !== sha256) fail();
            }
            const checkpoint = state.documentRecovery;
            if (checkpoint) {
              const originalIndex = (kind === 'image' ? checkpoint.plan.images : checkpoint.plan.files).indexOf(filePath);
              if (originalIndex < 0 || checkpoint.parts[`${kind}:${originalIndex}`]?.sha256 !== sha256) fail();
            }
            parts[`${kind}:${index}`] = { status: 'pending', sha256 };
          }
        }
        checkSignal();
        save({ ...state, protocol: !partial && (plan.textTransport || plan.verifiedMediaAction) ? 'workflow-delivery/v2' : state.protocol,
          plan: structuredClone(plan), planHash: hash(JSON.stringify(plan)), parts });
      } finally { preparing = false; }
    },
    async dispatch(id, send) {
      checkSignal();
      const part = state.parts[id];
      if (!part || busy) fail();
      if (part.status === 'sent') return { ok: true, ...part.receipt };
      if ((part.status === 'sending' || part.status === 'unknown') && !options.allowUnknown) {
        throw new Error('workflow_delivery_outcome_unknown');
      }
      busy = true;
      try {
        const [kind, index] = id.split(':');
        if (kind !== 'text') {
          const filePath = (kind === 'image' ? state.plan?.images : state.plan?.files)?.[Number(index)];
          if (!filePath || await fileHash(filePath) !== part.sha256) fail();
        }
        checkSignal();
        // Durable sending checkpoint precedes the platform call. A crash is unknown.
        save({ ...state, parts: { ...state.parts, [id]: { ...part, status: 'sending' } } });
        checkSignal();
        let sent: SendResult;
        try { sent = await send(); }
        catch (error) {
          save({ ...state, parts: { ...state.parts, [id]: { ...part, status: 'unknown' } } });
          throw error;
        }
        save({ ...state, parts: { ...state.parts, [id]: sent.ok
          ? { ...part, status: 'sent', receipt: { messageId: sent.messageId, cardId: sent.cardId } }
          : { ...part, status: 'unknown' } } });
        return sent;
      } finally { busy = false; }
    },
  };
  return {
    result: state.result,
    get plan() { return state.plan ? structuredClone(state.plan) : undefined; },
    get requiresPreparedPlan() { return state.requiresPreparedPlan === true; },
    get hasUnconfirmedEffects() { return Object.values(state.effects || {}).some((effect) => effect.status !== 'done'); },
    async recoverDocumentPlan(): Promise<boolean> {
      checkSignal();
      if (state.plan) return true;
      const checkpoint = state.documentRecovery;
      if (!checkpoint) return false;
      if (Object.values(state.effects || {}).some((effect) => effect.status !== 'done')) throw new Error('workflow_delivery_effect_requires_reconciliation');
      const created = state.effects?.['document:create'];
      if (!created || created.status !== 'done' || !isFeishuCreatedDocumentReceipt(created.value)) return false;
      const guide = state.effects?.['document:guide']?.value;
      if (guide != null && !isFeishuCreatedDocumentReceipt(guide)) fail();
      await journal.prepare({ ...checkpoint.plan, text: buildFeishuDocumentRecoveryMessage(created.value, guide) });
      return true;
    },
    snapshot, journal,
    beginAttempt() { checkSignal(); save({ ...state, attempts: state.attempts + 1 }); },
  };
}
