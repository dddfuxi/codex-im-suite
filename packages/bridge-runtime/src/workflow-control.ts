import fs from 'node:fs';
import path from 'node:path';
import { CTI_HOME } from './config.js';
import { readWorkflowStatus, requestWorkflowRetry } from './workflow-status.js';
import { admitWorkflowRetry, matchesQueuedWorkflowRetry, matchesWorkflowRetryIntent } from './workflow-retry-admission.js';
import { WORKFLOW_CONTROL_PROTOCOL, type WorkflowControlRequest, type WorkflowControlResponse, type WorkflowRetryIntent } from '@codex-im-suite/contracts';
export { WORKFLOW_CONTROL_PROTOCOL, type WorkflowControlRequest, type WorkflowControlResponse } from '@codex-im-suite/contracts';

export function workflowControlDirectories(ctiHome = process.env.CTI_HOME?.trim() || CTI_HOME) {
  const root = path.join(path.resolve(ctiHome), 'runtime', 'workflow-control');
  return { requests: path.join(root, 'requests'), responses: path.join(root, 'responses') };
}

export function parseWorkflowRetryIntent(action: unknown, resultHash?: unknown, deliveryStatus?: unknown): WorkflowRetryIntent | undefined {
  if (action === 'retry_execution' && resultHash === undefined && deliveryStatus === undefined) return { action };
  if ((action === 'retry_delivery' || action === 'deliver_partial')
    && typeof resultHash === 'string' && /^[a-f0-9]{64}$/u.test(resultHash)
    && (deliveryStatus === 'pending' || deliveryStatus === 'sending' || deliveryStatus === 'succeeded'
      || deliveryStatus === 'failed' || deliveryStatus === 'unknown')) return { action, resultHash, deliveryStatus };
}

export function handleWorkflowControlRequest(request: WorkflowControlRequest, now = Date.now()): WorkflowControlResponse {
  const result = (ok: boolean, disposition: WorkflowControlResponse['disposition'], detail: string): WorkflowControlResponse => ({
    protocol: WORKFLOW_CONTROL_PROTOCOL, requestId: typeof request?.requestId === 'string' ? request.requestId : '', ok, disposition, detail,
  });
  const fields = request as Partial<Record<'resultHash' | 'deliveryStatus', unknown>>;
  const intent = parseWorkflowRetryIntent(request?.action, fields?.resultHash, fields?.deliveryStatus);
  if (!request || request.protocol !== WORKFLOW_CONTROL_PROTOCOL || !intent
    || Object.keys(request).some((key) => !['protocol', 'requestId', 'action', 'runId', 'requestedAt', ...Object.keys(intent)].includes(key))
    || typeof request.requestId !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/u.test(request.requestId)
    || typeof request.runId !== 'string' || !/^[a-zA-Z0-9._:-]{1,180}$/u.test(request.runId)
    || typeof request.requestedAt !== 'string') {
    return result(false, 'rejected', 'Workflow 控制请求无效。');
  }
  const timestamp = Date.parse(request.requestedAt);
  if (!Number.isFinite(timestamp) || timestamp > now + 1_000 || now - timestamp > 10_000) {
    return result(false, 'expired', 'Workflow 控制请求已过期，请刷新后重试。');
  }
  const run = readWorkflowStatus().runs.find((item) => item.id === request.runId);
  if (!run) return result(false, 'rejected', '未找到 Workflow。');
  if (!matchesWorkflowRetryIntent(run, intent)) return result(false, 'rejected', '任务操作或投递结果已变化，请刷新运行历程。');
  const admission = admitWorkflowRetry(run);
  if (run.status === 'retry_pending' || run.status === 'retrying') {
    if (!matchesQueuedWorkflowRetry(run) || (run.status === 'retry_pending' && !admission.allowed)) {
      return result(false, 'rejected', '现有重试请求已不满足安全重放条件。');
    }
    return { ...result(true, 'accepted', '该任务已有重试请求。'), run };
  }
  if (run.status !== 'failed' || !admission.allowed) {
    return result(false, 'rejected', '当前任务无法安全重放；请检查执行记录、附件和恢复条件。');
  }
  const updated = requestWorkflowRetry(run.id, 'manual', intent);
  return updated?.status === 'retry_pending'
    ? { ...result(true, 'accepted', run.delivery
      ? 'Runtime 已接受仅投递重试，不会重新执行 Agent；上次发送结果未知的部分可能重复。'
      : 'Runtime 已接受重试请求。'), run: updated }
    : result(false, 'rejected', 'Runtime 未接受重试请求。');
}

/** The daemon is the only official workflow writer; CLI clients only enqueue requests. */
export function startWorkflowControlService(options: { pollMs?: number } = {}) {
  const dirs = workflowControlDirectories();
  for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true });
  let stopped = false;
  const pollNow = () => {
    if (stopped) return;
    for (const name of fs.readdirSync(dirs.requests).filter((item) => /^[a-zA-Z0-9_-]{1,80}\.json$/u.test(item)).slice(0, 64)) {
      const source = path.join(dirs.requests, name);
      const target = path.join(dirs.responses, name);
      let result: WorkflowControlResponse;
      try {
        // A durable receipt is also the command's idempotency record. A
        // late duplicate must not become a new attempt after the run fails.
        try {
          const receipt = JSON.parse(fs.readFileSync(target, 'utf8')) as WorkflowControlResponse;
          if (receipt.protocol !== WORKFLOW_CONTROL_PROTOCOL || receipt.requestId !== name.slice(0, -5)) {
            throw new Error('invalid_control_receipt');
          }
          fs.unlinkSync(source);
          continue;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') continue;
        }
        const stat = fs.lstatSync(source);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4_096) throw new Error('invalid_request_file');
        const request = JSON.parse(fs.readFileSync(source, 'utf8')) as WorkflowControlRequest;
        if (request?.requestId !== name.slice(0, -5)) throw new Error('invalid_request_identity');
        result = handleWorkflowControlRequest(request);
      } catch {
        result = { protocol: WORKFLOW_CONTROL_PROTOCOL, requestId: name.slice(0, -5), ok: false, disposition: 'unavailable', detail: 'Runtime 无法处理 Workflow 请求，原账本保持保留。' };
      }
      // Response must be durable before consuming the command. Reprocessing a
      // queued/running retry is idempotent and cannot allocate another attempt.
      const temp = `${target}.${process.pid}.tmp`;
      try {
        fs.writeFileSync(temp, JSON.stringify(result), 'utf8');
        fs.renameSync(temp, target);
        fs.unlinkSync(source);
      } catch { /* retain request for the next poll or expiry */ }
      finally { try { fs.unlinkSync(temp); } catch { /* absent or locked */ } }
    }
  };
  const timer = setInterval(() => { try { pollNow(); } catch { /* state remains untouched */ } }, Math.max(50, options.pollMs || 200));
  timer.unref();
  return { pollNow, stop() { stopped = true; clearInterval(timer); } };
}
