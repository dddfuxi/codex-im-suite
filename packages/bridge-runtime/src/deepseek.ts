import type { StreamChatParams } from 'claude-to-im/host';
import type { Config } from './config.js';
import type { ExecutorManifest } from './executor-types.js';
import { unprotectCurrentUserText } from './mcp-credential-vault.js';

export const DEEPSEEK_ENDPOINT = 'https://api.deepseek.com/chat/completions';
export const DEEPSEEK_SECRET = 'CTI_DEEPSEEK_API_KEY_DPAPI';
export const isDeepSeekSecret = (name: string) => /^(?:CTI_)?DEEPSEEK_API_KEY(?:_DPAPI)?$/i.test(name);
export function deepSeekCiphertext(env: ReadonlyMap<string, string>) {
  const data = env.get(DEEPSEEK_SECRET);
  if (!data) return undefined;
  if (data.length > 32768 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(data) || Buffer.from(data, 'base64').toString('base64') !== data) {
    throw new Error('未执行：DeepSeek 密钥记录无效，请在机器人管理中重新保存。');
  }
  return data;
}
export type DeepSeekModel = 'deepseek-flash' | 'deepseek-v4-pro';
export function deepSeekModel(value?: string): DeepSeekModel {
  if (!value || value === 'deepseek-flash') return 'deepseek-flash';
  if (value === 'deepseek-v4-pro') return value;
  throw new Error('未执行：请在机器人管理中为 DeepSeek 选择 Flash 或 Pro。');
}

/** The encrypted record is bound to a single Windows account, bot and Feishu application.
 * Only the HTTPS transport receives this capability. It is never passed to tools or saved. */
export async function openDeepSeek(config: Config) {
  const id = config.managedBotId ?? 'default';
  const app = config.feishuAppId;
  const encrypted = config.deepseekApiKeyDpapi;
  const model = deepSeekModel(config.deepseekModel);
  if (!config.pinnedHarness || config.runtime !== 'codex' || config.defaultExecutorId !== 'deepseek'
      || (id !== 'default' && !/^[0-9a-f]{32}$/.test(id)) || !app || !/^[A-Za-z0-9_-]{1,180}$/.test(app) || !encrypted) {
    throw new Error('未执行：请在机器人管理中为当前飞书应用设置 DeepSeek API Key。');
  }
  try {
    const key = await unprotectCurrentUserText(encrypted, 'codex-im-suite/deepseek/v1\n' + id + '\n' + app);
    if (!/^sk-[A-Za-z0-9_-]{12,240}$/u.test(key)) throw new Error();
    return Object.freeze({
      model,
      authorize(endpoint: string) {
        if (endpoint !== DEEPSEEK_ENDPOINT) throw new Error('未执行：DeepSeek 服务地址不匹配。');
        return 'Bearer ' + key;
      },
      containsKey(text: string) { return text.includes(key); },
    });
  } catch {
    throw new Error('未执行：当前 Windows 用户无法读取此机器人的 DeepSeek 密钥。请在机器人管理中重新保存。');
  }
}
export type DeepSeekGrant = Awaited<ReturnType<typeof openDeepSeek>>;

export function deepSeekManifest(config: Config): ExecutorManifest {
  const model = deepSeekModel(config.deepseekModel);
  return {
    id: 'deepseek', displayName: model === 'deepseek-flash' ? 'DeepSeek Flash' : 'DeepSeek V4 Pro',
    kind: 'agent', capabilities: ['chat', 'code', 'repo_query', 'file_read', 'file_write', 'mcp_ops', 'artifact_delivery'],
    riskLevel: 'workspace_write', enabled: true, priority: 100,
    description: 'DeepSeek 官方 API，工具由当前机器人按工作区权限执行。',
    healthCheck: { kind: 'none' },
    configSchema: { model, modelSource: 'deepseek', baseUrl: 'https://api.deepseek.com', fallbackChain: [] },
  };
}

export function deepSeekToolSettings(config: Config, grant: DeepSeekGrant): Config {
  return {
    ...config, deepseekApiKeyDpapi: undefined, localAiKind: 'openai-compatible', localAiModel: grant.model,
    localAiApiKey: undefined, localAiBaseUrl: DEEPSEEK_ENDPOINT, localAiStream: false,
    localAiImageInput: false, localAiTextFileInput: false, localAiPdfInput: false,
    codexApiKey: undefined, codexBaseUrl: undefined, codexApiFallbackChain: [], codexRoutingMode: 'manual',
  };
}

export function deepSeekRejection(params: StreamChatParams, config: Config): string | undefined {
  if (/^\s*@(codex|claude|claude-cli|mavis|minimax|minimax-code|mavis-agent|ollama|local|codex-oss-ollama)(?=\s|$)/i.test(params.prompt)) {
    return '未执行：当前机器人已绑定 DeepSeek，请改发给对应机器人或在中控切换执行器。';
  }
  if (params.files?.length || params.executionRequirement?.kind === 'input_evidence_required') {
    return '未执行：此 DeepSeek 机器人暂不接收附件。请改发文字或切换到支持附件的机器人。';
  }
  if (params.executionRequirement && params.executionRequirement.kind !== 'none') {
    if (params.interactionMode === 'response_only' || params.interactionMode === 'classifier' || params.groupTextOnly) {
      return '未执行：当前回合只允许文字回答。';
    }
    const plan = params.workspacePlan;
    if (!plan) return '未执行：DeepSeek 工具任务需要已核验的工作区，请先选择项目。';
    if ((config.codexSandboxMode === 'read-only' || params.permissionMode === 'plan')
        && [plan.primaryWorkspace, ...plan.temporaryMounts].some(mount => mount.accessMode !== 'read_only')) {
      return '未执行：当前只读权限与工作区写入计划不符。';
    }
  }
}

export function deepSeekHttpMessage(status: number): string {
  const message = status === 401 || status === 403 ? '请在机器人管理中核对当前应用的 DeepSeek API Key 和权限'
    : status === 402 ? '请检查 DeepSeek 账户余额'
    : status === 429 ? '请求过于频繁，请稍后再试'
    : status >= 500 ? '服务暂时不可用，请稍后再试' : '请求被拒绝，请核对模型和请求内容';
  return 'DeepSeek 请求失败（HTTP ' + status + '），' + message + '。';
}
