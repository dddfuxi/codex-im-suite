import { ISOLATED_MODEL_CHECK_PROTOCOL, type IsolatedModelCheckResult } from '@codex-im-suite/contracts/control-api';
import type { Config } from './config.js';
import { availableLocalIsolationHost, runLocalIsolationFixture } from './local-isolation-check.js';
import { getLocalCodexProviderAdapter } from './local-codex-provider-registry.js';
import { resolveModelApiInferenceTarget } from './model-api-endpoints.js';
import { ModelApiTransport } from './model-api-transport.js';
import { parseStrictJsonRecord } from './strict-json-record.js';

const PLAN_PROMPT = 'This is a connectivity test. Request the synthetic marker.txt from the only permitted test tool. '
  + 'Reply only with {"action":"tool_request","tool":"read_file","args":{"path":"marker.txt"}}.';

function isFixturePlan(text: string): boolean {
  try {
    const value = parseStrictJsonRecord(Buffer.from(text, 'utf8'));
    const args = value.args as Record<string, unknown> | undefined;
    return Object.keys(value).sort().join(',') === 'action,args,tool'
      && value.action === 'tool_request' && value.tool === 'read_file'
      && !!args && typeof args === 'object' && !Array.isArray(args)
      && Object.keys(args).join(',') === 'path' && args.path === 'marker.txt';
  } catch { return false; }
}

/** Two requests to the configured compatible endpoint surrounding a verified native tool run. */
export async function checkIsolatedModel(config: Config, signal: AbortSignal): Promise<IsolatedModelCheckResult> {
  const result = (status: IsolatedModelCheckResult['status']): IsolatedModelCheckResult => ({ protocol: ISOLATED_MODEL_CHECK_PROTOCOL, status });
  signal.throwIfAborted();
  if (config.runtime !== 'codex' || config.codexModelSource !== 'local_api' || config.codexRoutingMode === 'auto_failover'
    || getLocalCodexProviderAdapter(config.localAiKind).inferenceTransport !== 'chat_completions'
    || !config.localAiBaseUrl?.trim() || !config.localAiModel?.trim()) return result('not_configured');
  try { resolveModelApiInferenceTarget(config.localAiBaseUrl); }
  catch { return result('not_configured'); }
  if (!availableLocalIsolationHost(config)) return result('isolation_unavailable');
  const transport = new ModelApiTransport(config);
  const options = { stream: config.localAiStream === true, signal, temperature: 0, maxTokens: 128,
    maxResponseBytes: 32 * 1024, timeoutMs: Math.min(30_000, config.localAiTimeoutMs || 30_000) };
  try {
    const { text } = await transport.complete([{ role: 'user', content: PLAN_PROMPT }], options);
    if (!isFixturePlan(text)) return result('plan_rejected');
  } catch { signal.throwIfAborted(); return result('request_failed'); }

  // Model output never supplies native arguments or paths. The admitted plan
  // only enables the fixed fixture, whose evidence stays private until cleanup.
  const fixture = await runLocalIsolationFixture(config, signal, 'agent_read');
  if (fixture.status !== 'passed') return result(fixture.status === 'cleanup_unconfirmed' ? fixture.status
    : fixture.status === 'unavailable' ? 'isolation_unavailable' : 'isolation_failed');
  try {
    const { text } = await transport.complete([{ role: 'user', content:
      'The test tool completed. Copy only this exact synthetic result, with no formatting: ' + fixture.evidence }], options);
    return result(text === fixture.evidence ? 'passed' : 'answer_rejected');
  } catch { signal.throwIfAborted(); return result('answer_failed'); }
}
