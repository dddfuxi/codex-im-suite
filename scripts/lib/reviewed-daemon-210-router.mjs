// The 2.0.4 release has backports between the old SSE helpers. Keep those
// islands byte-identical; select only the reviewed owners, never line numbers.
function unique(text, marker) {
  const at = text.indexOf(marker);
  if (at < 0 || at !== text.lastIndexOf(marker)) throw new Error('Missing or ambiguous router anchor: ' + marker);
  return at;
}

function span(text, start, end) {
  const at = unique(text, start);
  const until = unique(text, end);
  if (until <= at) throw new Error('Invalid router boundaries: ' + start);
  return text.slice(at, until);
}

export function routerChanges(baseline, built) {
  const changes = [];
  function add(id, before, after) {
    changes.push({ id: 'router.' + id, before, after });
  }
  function replace(id, start, end) {
    add(id, span(baseline, start, end), span(built, start, end));
  }
  function configLine(text) {
    const offset = unique(text, '    localLlmRouterMode: ');
    return text.slice(offset, text.indexOf('\n', offset));
  }
  add('legacy-mode', configLine(baseline), configLine(built));
  // Only splice the cancellation contract. The surrounding CLI launch and
  // filesystem bindings belong to the installed build.
  const cli = text => span(text, '    CodexLocalCliProvider = class {', '      async runJsonToolProtocolBody(');
  const state = text => span(cli(text), '        params = { ...params, abortController };', '        let finish;');
  add('cleanup-state', state(baseline), state(built));
  for (const [name, prefix] of [['compatible', '                  '], ['oss', '                if (runtimeToolLoop) ']]) {
    const call = text => {
      const scope = cli(text);
      const start = unique(scope, '\n' + prefix + 'await this.runJsonToolProtocol(controller, params, model, baseUrl, attachments');
      return scope.slice(start, scope.indexOf('\n', start + 1));
    };
    add('cleanup-' + name, call(baseline), call(built));
  }
  const cleanup = text => cli(text).slice(unique(cli(text), '              finish();\n            }\n          },\n          cancel:'));
  add('cleanup-outcome', cleanup(baseline), cleanup(built));
  const mavis = text => span(text, 'var MavisExecutorProvider = class {', 'function upsertBindingForResume(');
  const submit = text => span(mavis(text), '  async preDispatch(', '  async streamUntilFinish(');
  const direct = text => mavis(text).slice(unique(mavis(text), '  streamChat(params) {'));
  add('external-submit', submit(baseline), submit(built));
  add('external-direct', direct(baseline), direct(built));

  for (const name of ['providerAttempt', 'ownedProviderStream', 'bindProviderReader', 'localRouterEnabled', 'providerTurnRoute', 'providerRejection']) {
    if (baseline.includes('function ' + name + '(')) throw new Error('Duplicate release symbol: ' + name);
  }
  add('stream-policy', span(baseline, 'function tryParseJson(', 'function extractJsonObject4('),
    span(built, 'function tryParseJson(', '// src/codex-api-failover-provider.ts\nfunction isCodexApiFailoverError('));
  add('error-policy', span(baseline, 'function getProviderTerminalError(', 'function applyWorkflowFailureRetryPolicy('),
    span(built, 'function truncatePreview(', 'function applyWorkflowFailureRetryPolicy('));
  add('remove-old-parser', span(baseline, 'function isCodexApiFailoverError(', 'function buildDeterministicToolAnswer('), '');
  add('remove-rescan', span(baseline, 'function commitsFailoverCandidate(', 'function isCodexSourceConfigured('), '');
  add('attempts', span(baseline, 'function formatMemoryContext(', 'function buildExecutorSourceStatus('),
    span(built, 'function isCodexApiFailoverError(', '// src/provider-turn-route.ts')
    + span(built, 'function localRouterEnabled(', '// src/provider-health-circuit.ts')
    + span(built, 'function providerRejection(', 'function buildExecutorSourceStatus('));
  replace('hub', 'var HubLlmProvider = class {', 'function collectTsFiles(');
  replace('evidence', 'function emptyStreamEvidence(', 'function flushWorkflowEvidence(');
  replace('workflow-owner', 'var ObservedLLMProvider = class {', 'function buildExecutorRegistry(');
  replace('factory', 'async function resolveExecutionProvider(', 'async function resolveProvider(');
  return changes;
}
