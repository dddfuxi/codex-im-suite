import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { WORKFLOW_CONTROL_PROTOCOL, parseWorkflowRetryIntent, workflowControlDirectories, type WorkflowControlRequest, type WorkflowControlResponse } from './workflow-control.js';

async function main() {
  const [action, runId, ...rest] = process.argv.slice(2);
  const intent = rest.length === 1 && rest[0] === '--json' && action === 'retry_execution'
    ? parseWorkflowRetryIntent(action)
    : rest.length === 3 && rest[2] === '--json' ? parseWorkflowRetryIntent(action, rest[0], rest[1]) : undefined;
  if (!intent || !/^[a-zA-Z0-9._:-]{1,180}$/u.test(runId || '')) {
    throw new Error('Workflow 操作或结果绑定无效。');
  }
  const dirs = workflowControlDirectories();
  for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true });
  const requestId = crypto.randomUUID();
  const request: WorkflowControlRequest = { protocol: WORKFLOW_CONTROL_PROTOCOL, requestId, runId, requestedAt: new Date().toISOString(), ...intent };
  const requestPath = path.join(dirs.requests, `${requestId}.json`);
  const responsePath = path.join(dirs.responses, `${requestId}.json`);
  const temp = `${requestPath}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(request), 'utf8');
    fs.renameSync(temp, requestPath);
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      if (fs.existsSync(responsePath)) {
        const response = JSON.parse(fs.readFileSync(responsePath, 'utf8')) as WorkflowControlResponse;
        if (response.protocol !== WORKFLOW_CONTROL_PROTOCOL || response.requestId !== requestId) throw new Error('Workflow 响应身份不匹配。');
        process.stdout.write(`${JSON.stringify(response)}\n`);
        process.exitCode = response.ok ? 0 : 2;
        return;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 80));
    }
    throw new Error('Bridge 未在限定时间内响应；请检查 Bridge 状态后刷新任务。');
  } finally {
    for (const file of [temp, requestPath, responsePath]) { try { fs.unlinkSync(file); } catch { /* best effort */ } }
  }
}

main().catch(() => {
  process.stdout.write(`${JSON.stringify({ protocol: WORKFLOW_CONTROL_PROTOCOL, ok: false, detail: 'Workflow 控制失败，请检查 Bridge 和 Runtime CLI 状态。' })}\n`);
  process.exitCode = 1;
});
