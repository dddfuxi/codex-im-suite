import type { Config } from './config.js';
import type { StreamChatParams } from 'claude-to-im/host';
import { getLocalRouterMode } from './local-llm-router.js';
import { getLocalCodexProviderCapabilities } from './local-codex-provider-registry.js';

export function localRouterEnabled(config: Config): boolean {
  return (config.ollamaEnabled ?? config.localLlmEnabled) === true
    && config.localLlmRouterEnabled !== false && config.localLlmForceHub !== false;
}

/** Decide the allowed providers before any shortcut (including classifiers). */
export function providerTurnRoute(config: Config, executor: string, params: StreamChatParams) {
  const routerMode = getLocalRouterMode(config);
  const routerEnabled = localRouterEnabled(config);
  const restricted = params.interactionMode === 'classifier' || params.interactionMode === 'response_only';
  const manualLocal = executor === 'codex' && config.codexModelSource === 'local_api'
    && config.codexRoutingMode !== 'auto_failover';
  const chatApi = getLocalCodexProviderCapabilities(config.localAiKind).inferenceTransport === 'chat_completions';
  const compatible = manualLocal && chatApi;
  const localOnly = routerMode === 'local_only';
  return {
    routerMode, routerEnabled, restricted, manualLocal, compatible, localOnly,
    controlledInput: chatApi || config.toolIsolationMode === 'windows_appcontainer',
    isolatedOss: manualLocal && !compatible && config.toolIsolationMode === 'windows_appcontainer',
    allowExternal: !localOnly && !restricted,
    allowPrimary: !localOnly || manualLocal,
  };
}
