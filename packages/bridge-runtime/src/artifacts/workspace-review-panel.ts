import fs from 'node:fs';
import path from 'node:path';
import {
  WORKSPACE_REVIEW_PANEL_PROTOCOL, type WorkspaceReviewPanelRequest, type WorkspaceReviewPanelResult,
} from '@codex-im-suite/contracts/control-api';
import { parseStrictJsonRecord } from '../strict-json-record.js';
import { assertUnredirectedPath, isCommittedIsolationReviewPhase, readBoundedIsolationFile, readCommittedWorkspaceReview } from './isolation-lease.js';
import { resolveTurnDirectory } from './session-scratch.js';

const requestPattern = /^[a-f0-9]{32}$/u;
const idPattern = /^[A-Za-z0-9._:-]{1,180}$/u;
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';

export function readWorkspaceReviewPanel(scratchRoot: string, input: WorkspaceReviewPanelRequest): WorkspaceReviewPanelResult {
  if (!input || Object.keys(input).length !== 4
    || typeof input.sessionId !== 'string' || !idPattern.test(input.sessionId)
    || typeof input.turnId !== 'string' || !idPattern.test(input.turnId)
    || (input.requestId !== null && (typeof input.requestId !== 'string' || !requestPattern.test(input.requestId)))
    || !Number.isSafeInteger(input.offset) || input.offset < 0 || input.offset >= 2048
    || (input.requestId === null && input.offset !== 0)) throw new Error('workspace_review_invalid_request');
  const result: WorkspaceReviewPanelResult = { protocol: WORKSPACE_REVIEW_PANEL_PROTOCOL, requestIds: [], review: null };
  const directory = path.join(resolveTurnDirectory(scratchRoot, input), 'isolation');
  assertUnredirectedPath(directory, true);
  const readDigest = (requestId: string) => {
    const record = parseStrictJsonRecord(readBoundedIsolationFile(path.join(directory, requestId, 'execution.json'), 128 * 1024));
    return record.schema === 'cti-isolation-lease/v1' && record.source === 'runtime_turn_storage'
      && record.sessionId === input.sessionId && record.turnId === input.turnId && record.requestId === requestId
      && isCommittedIsolationReviewPhase(record) && record.diskCleanup === 'removed'
      && typeof record.changeReviewSha256 === 'string' && /^[a-f0-9]{64}$/u.test(record.changeReviewSha256)
      ? record.changeReviewSha256 : null;
  };
  let dir: fs.Dir;
  try { dir = fs.opendirSync(directory); }
  catch (error) { if (missing(error) && input.requestId === null) return result; throw error; }
  try {
    let count = 0;
    for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
      if (++count > 32) throw new Error('workspace_review_scan_limit');
      if (!entry.isDirectory() || !requestPattern.test(entry.name)) continue;
      // Discovery is only a selector. Verify the committed review when opened.
      try { if (readDigest(entry.name)) result.requestIds.push(entry.name); }
      catch (error) { if (!missing(error)) throw error; }
    }
  } finally { dir.closeSync(); }
  result.requestIds.sort();
  const requestId = input.requestId ?? (result.requestIds.length === 1 ? result.requestIds[0] : null);
  if (!requestId) return result;
  if (!result.requestIds.includes(requestId)) throw new Error('workspace_review_unavailable');
  const reviewSha256 = readDigest(requestId);
  if (!reviewSha256) throw new Error('workspace_review_unavailable');
  const { review } = readCommittedWorkspaceReview(scratchRoot, { ...input, requestId, reviewSha256 }, { readOnly: true });
  if (input.offset !== 0 && input.offset >= review.changes.length) throw new Error('workspace_review_offset_invalid');
  result.review = { requestId, reviewSha256, offset: input.offset, total: review.changes.length,
    changes: review.changes.slice(input.offset, input.offset + 32).map((change, i) => ({
      index: input.offset + i + 1, mountIndex: change.mountIndex, relativePath: change.relativePath,
      before: change.before?.kind ?? null, after: change.after?.kind ?? null,
    })) };
  return result;
}
