import type { ArtifactEncodingInspectorHost, PreparedReplyDelivery, ReplyDeliveryJournal } from '../host.js';
import type { SendResult } from '../types.js';

export class ReplyAttachmentInspectionError extends Error {
  constructor() { super('artifact_encoding_inspection_failed'); }
}

/** The Runtime has already admitted these pending paths; do not rediscover files here. */
export async function inspectReplyAttachments(files: string[], inspector?: ArtifactEncodingInspectorHost): Promise<void> {
  if (!files.length) return;
  try {
    if (!inspector) throw new ReplyAttachmentInspectionError();
    const result = await inspector.inspectFiles({ files });
    if (!result.ok || result.issues.length) throw new ReplyAttachmentInspectionError();
  } catch { throw new ReplyAttachmentInspectionError(); }
}

/** Release the turn on cancellation while still observing any late durable operation result. */
export function waitForReplyOperation<T>(perform: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  if (!signal) return perform();
  return new Promise<T>((resolve, reject) => {
    const abort = () => { signal.removeEventListener('abort', abort); reject(signal.reason || new DOMException('Delivery cancelled', 'AbortError')); };
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) { abort(); return; }
    Promise.resolve().then(() => { signal.throwIfAborted(); return perform(); }).then(
      (result) => { signal.removeEventListener('abort', abort); resolve(result); },
      (error) => { signal.removeEventListener('abort', abort); reject(error); },
    );
  });
}

/** Part IDs stay stable so retries can skip any acknowledged part regardless of send order. */
export async function dispatchReplyDelivery(input: {
  plan: PreparedReplyDelivery;
  journal?: ReplyDeliveryJournal;
  signal?: AbortSignal;
  inspectAttachments?: (files: string[]) => Promise<void>;
  attachmentsFirst?: boolean;
  sendText: () => Promise<SendResult>;
  sendImage: (file: string, index: number) => Promise<SendResult>;
  sendFile: (file: string, index: number) => Promise<SendResult>;
}): Promise<SendResult> {
  const wait = <T>(perform: () => Promise<T>) => waitForReplyOperation(perform, input.signal);
  if (input.journal) await wait(() => input.journal!.prepare(input.plan));
  if (input.inspectAttachments && (input.plan.images.length || input.plan.files.length)) {
    // A restored plan may contain acknowledged artifacts that have already been removed.
    // Only its trusted Journal can identify and admit the pending subset.
    if (!input.journal?.inspectPendingAttachments) throw new ReplyAttachmentInspectionError();
    await wait(() => input.journal!.inspectPendingAttachments!(input.inspectAttachments!));
  }
  const dispatch = (id: string, send: () => Promise<SendResult>) => wait(() => input.journal ? input.journal.dispatch(id, send) : send());
  const text = input.attachmentsFirst ? undefined : await dispatch('text', input.sendText);
  if (text && !text.ok) return text;
  for (const [index, file] of input.plan.images.entries()) {
    const result = await dispatch(`image:${index}`, () => input.sendImage(file, index));
    if (!result.ok) return result;
  }
  for (const [index, file] of input.plan.files.entries()) {
    const result = await dispatch(`file:${index}`, () => input.sendFile(file, index));
    if (!result.ok) return result;
  }
  return text ?? await dispatch('text', input.sendText);
}
