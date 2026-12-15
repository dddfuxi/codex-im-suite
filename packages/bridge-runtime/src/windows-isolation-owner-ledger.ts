import { WINDOWS_ISOLATION_PROTOCOL } from '@codex-im-suite/contracts/windows-isolation';
import { parseStrictJsonRecord } from './strict-json-record.js';

const fields = ['protocol', 'requestId', 'profileName', 'ownerPid', 'ownerStartedAt', 'phase', 'profileCreated', 'profileDeleted'];
const isPid = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 0xffffffff;

export interface IsolationDispatchInterruption {
  runtimePid: number;
  lastDispatchedSequence: number;
  lastSettledSequence: number;
}

export interface IsolationReviewCompletion {
  runtimePid: number;
  sequence: number;
  reviewSha256: string;
}

function readReviewCompletion(raw: unknown): IsolationReviewCompletion {
  const error = () => new Error('windows_isolation_owner_ledger_invalid');
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw error();
  const { runtimePid, sequence, reviewSha256 } = raw as Record<string, unknown>;
  if (Object.keys(raw).length !== 3 || !isPid(runtimePid) || typeof sequence !== 'number' || !Number.isSafeInteger(sequence)
      || sequence < 1 || sequence > 256 || typeof reviewSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(reviewSha256)) throw error();
  return { runtimePid, sequence, reviewSha256 };
}

function readInterruption(value: unknown): IsolationDispatchInterruption {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('windows_isolation_owner_ledger_invalid');
  const { runtimePid, lastDispatchedSequence, lastSettledSequence } = value as Record<string, unknown>;
  if (Object.keys(value).length !== 3 || !isPid(runtimePid) || typeof lastDispatchedSequence !== 'number'
      || !Number.isSafeInteger(lastDispatchedSequence) || lastDispatchedSequence < 1 || lastDispatchedSequence > 256
      || (lastSettledSequence !== lastDispatchedSequence && lastSettledSequence !== lastDispatchedSequence - 1)) {
    throw new Error('windows_isolation_owner_ledger_invalid');
  }
  return { runtimePid, lastDispatchedSequence, lastSettledSequence };
}

/** Private native ledger; interruption markers are only legal for a cleaned terminal owner. */
export function parseIsolationOwnerLedger(bytes: Uint8Array, requestId: string, expectedPhase?: 'prepared' | 'projected' | 'terminal') {
  const value = parseStrictJsonRecord(bytes);
  const phase = value.phase;
  const abandoned = Object.hasOwn(value, 'abandonedBeforeDispatch');
  const duringPreparation = Object.hasOwn(value, 'abandonedDuringPreparation');
  const interrupted = Object.hasOwn(value, 'interruptedAfterDispatch');
  const reviewed = Object.hasOwn(value, 'reviewCompletion');
  const interruption = interrupted ? readInterruption(value.interruptedAfterDispatch) : undefined;
  const reviewCompletion = reviewed ? readReviewCompletion(value.reviewCompletion) : undefined;
  const abandonedRuntimePid = value.abandonedBeforeDispatch;
  if (Object.keys(value).length !== fields.length + Number(abandoned) + Number(duringPreparation) + Number(interrupted) + Number(reviewed)
      || fields.some(field => !Object.hasOwn(value, field))
      || value.protocol !== WINDOWS_ISOLATION_PROTOCOL || value.requestId !== requestId
      || value.profileName !== `CodexImSuite.Execution.${requestId}` || !isPid(value.ownerPid)
      || typeof value.ownerStartedAt !== 'string' || !Number.isFinite(Date.parse(value.ownerStartedAt))
      || (phase !== 'prepared' && phase !== 'projected' && phase !== 'running' && phase !== 'idle' && phase !== 'terminal')
      || (expectedPhase !== undefined && phase !== expectedPhase)
      || typeof value.profileCreated !== 'boolean' || typeof value.profileDeleted !== 'boolean'
      || (value.profileDeleted && !value.profileCreated)
      || (phase !== 'terminal' && (!value.profileCreated || value.profileDeleted))
      || (abandoned && (phase !== 'terminal' || !isPid(abandonedRuntimePid) || abandonedRuntimePid === value.ownerPid || !value.profileCreated || !value.profileDeleted))
      || (interruption && (abandoned || phase !== 'terminal' || interruption.runtimePid === value.ownerPid || !value.profileCreated || !value.profileDeleted))
      || (reviewCompletion && (interrupted || abandoned || phase !== 'terminal' || reviewCompletion.runtimePid === value.ownerPid
        || !value.profileCreated || !value.profileDeleted))
      || (duringPreparation && (!abandoned || value.abandonedDuringPreparation !== true))) {
    throw new Error('windows_isolation_owner_ledger_invalid');
  }
  return { phase, ownerPid: value.ownerPid, profileCreated: value.profileCreated, profileDeleted: value.profileDeleted,
    abandonedRuntimePid: isPid(abandonedRuntimePid) ? abandonedRuntimePid : undefined, abandonedDuringPreparation: duringPreparation,
    interruption, reviewCompletion };
}
