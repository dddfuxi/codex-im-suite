import path from 'node:path';
import { readWorkspaceReviewPanel } from './artifacts/workspace-review-panel.js';
import { resolveDefaultTurnScratchRoot } from './artifacts/session-scratch.js';
import { parseStrictJsonRecord } from './strict-json-record.js';
import type { WorkspaceReviewPanelRequest } from '@codex-im-suite/contracts/control-api';

try {
  const [action, format, ...extra] = process.argv.slice(2);
  const payload = Buffer.from(process.env.CTI_WORKSPACE_REVIEW_QUERY ?? '', 'utf8');
  const home = process.env.CTI_HOME;
  if (action !== 'inspect' || format !== '--json' || extra.length || !home || !path.isAbsolute(home) || payload.length > 4096)
    throw new Error('workspace_review_invalid_request');
  const request = parseStrictJsonRecord(payload) as unknown as WorkspaceReviewPanelRequest;
  console.log(JSON.stringify(readWorkspaceReviewPanel(resolveDefaultTurnScratchRoot(home), request)));
} catch {
  process.stdout.write('{"error":"workspace_review_unavailable"}\n');
  process.exitCode = 1;
}
