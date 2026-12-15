import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import type { BridgeStore, LLMProvider, StreamChatParams } from 'claude-to-im/host';
import { CTI_HOME, type Config } from './config.js';
import { currentOwnerSnapshot } from './artifacts/workspace-change-approval.js';
import { readSessionExecutorDefaults } from './executor-registry.js';
import { getLocalRouterMode } from './local-llm-router.js';

type Inbound = Parameters<NonNullable<LLMProvider['withInboundTurn']>>[0];
type Scope = { inbound: Inbound; selected?: { id: string; session: string }; closed?: boolean };
const prefix = /^\s*@(dsh|deepseek-harness|codex|claude|claude-cli|minimax|minimax-code|mavis|mavis-agent)(?=\s|$)/iu;
const retryExecutor = Symbol('workflow-original-executor');
type RetryParams = StreamChatParams & { [retryExecutor]?: string };

/** A retry cannot acquire a new executor by editing a prompt or switching session defaults. */
export function bindRetryExecutor(params: StreamChatParams, id?: string): StreamChatParams {
  return Object.assign(params, { [retryExecutor]: id || '' });
}

function requested(text: string): string | undefined {
  const name = prefix.exec(text)?.[1].toLowerCase();
  if (!name) return;
  if (name === 'codex') return name;
  if (name === 'dsh' || name === 'deepseek-harness') return 'deepseek-harness';
  if (name.startsWith('claude')) return 'claude-cli';
  return 'mavis-agent';
}

/** Legacy bots have no DSH grant. Do not send an explicit DSH request (or
 * its classifier copy) to the old default while the user is configuring it. */
export function guardLegacyHarness(provider: LLMProvider, reject: (message: string) => ReadableStream<string>): LLMProvider {
  const disabled = new AsyncLocalStorage<boolean>();
  return {
    withInboundTurn: (source, run) => disabled.run(requested(source.text) === 'deepseek-harness', run),
    streamChat: params => disabled.getStore()
      ? reject('未执行：请先在本机设置中启用 DeepSeek Harness，配置模型接入并重启 Bridge。')
      : provider.streamChat(params),
  };
}

export function harnessConfig(config: Config, id: string): Config {
  return {
    ...config, pinnedHarness: true, defaultExecutorId: id, runtime: id === 'claude-cli' ? 'claude' : 'codex',
    enabledExecutorIds: Object.freeze([id]), mavisDefaultExecutor: false,
    mavisEnabled: id === 'mavis-agent' && config.mavisEnabled, deepseekApiKeyDpapi: undefined,
    dshApiKeyDpapi: id === 'deepseek-harness' ? config.dshApiKeyDpapi : undefined,
    ...(id !== 'codex' ? { codexApiKey: undefined, codexBaseUrl: undefined, codexModel: undefined,
      localAiApiKey: undefined, localLlmRouterEnabled: false, codexApiFallbackChain: [] } : {}),
  };
}

/** No global "current executor". Each daemon owns its map, and each ingress
 * keeps the same choice across classifiers, evidence recovery and the answer. */
export function createHarnessRouter(config: Config, store: Pick<BridgeStore, 'getChannelBinding'>,
  providers: ReadonlyMap<string, LLMProvider>, reject: (message: string) => ReadableStream<string>): LLMProvider {
  const context = new AsyncLocalStorage<Scope>();
  const allowed = config.enabledExecutorIds ?? [config.defaultExecutorId!];
  return {
    withInboundTurn(inbound, run) {
      const scope: Scope = { inbound };
      return context.run(scope, async () => {
        try { await run(); } finally { scope.closed = true; }
      });
    },
    streamChat(params: RetryParams) {
      if (params.abortController?.signal.aborted) return reject('本轮已取消。');
      const scope = context.getStore();
      const source = scope?.inbound;
      const hint = source && requested(source.text);
      let session = params.sessionId;
      if (source) {
        const binding = store.getChannelBinding(source.channelType, source.chatId);
        if (scope.closed || !binding?.active || binding.chatId !== source.chatId || binding.channelType !== source.channelType
          || (params.sourceChatId && params.sourceChatId !== source.chatId)
          || (params.sourceChannelType && params.sourceChannelType !== source.channelType)
          || (params.sourceUserId && params.sourceUserId !== source.userId)
          || (params.sourceMessageId && params.sourceMessageId !== source.messageId))
          return reject('未执行：原会话绑定已变更，请在原会话重新发起。');
        session = binding.codepilotSessionId;
        if (!session || (scope.selected && scope.selected.session !== session)
          || (params.sessionId !== session && !params.sessionId.startsWith(session + ':')))
          return reject('未执行：无法核验执行器的会话归属。');
        if (hint && (!source.privateOwner || source.channelType !== 'feishu' || binding.chatType !== 'p2p'
          || !source.userId || !currentOwnerSnapshot(path.join(CTI_HOME, 'data', 'permissions.json'),
            { channel: 'feishu', userId: source.userId, chatId: source.chatId, messageId: source.messageId })))
          return reject('未执行：仅当前 Owner 可在飞书私聊中临时指定执行器。');
      }
      let id = params[retryExecutor] ?? scope?.selected?.id ?? hint;
      if (id === undefined) {
        try { id = (config.enabledExecutorIds && readSessionExecutorDefaults(config)[session]) ?? config.defaultExecutorId; }
        catch { return reject('未执行：会话执行器设置无法核验，请在本机面板检查。'); }
      }
      if (!id || !allowed.includes(id)) return reject('未执行：原执行器未启用，请在设置中启用或重新选择会话执行器。');
      const selected = providers.get(id);
      if (!selected) return reject('未执行：所选执行器未就绪，请在设置中检查安装和模型授权。');
      if (getLocalRouterMode(config) === 'local_only' && id !== 'codex') return reject('未执行：仅本地模式不允许所选执行器。');
      if (scope) scope.selected = { id, session };
      const prompt = hint && requested(params.prompt) === hint ? params.prompt.replace(prefix, '').trimStart() : params.prompt;
      if (!prompt.trim()) return reject('请在执行器名称后写明任务。');
      return selected.streamChat({
        ...params, prompt, sdkSessionId: undefined, forceFreshThread: true,
        ...(id === 'codex' ? {} : { model: undefined, provider: undefined }),
      });
    },
  };
}
