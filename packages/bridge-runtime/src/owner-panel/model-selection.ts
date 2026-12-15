import type { LLMProvider, StreamChatParams } from 'claude-to-im/host';
import type { Config } from '../config.js';
import type { CodexModelSource, CodexReasoningEffort } from '../codex-execution-profile.js';

export interface OwnerModelChoice {
  source: Exclude<CodexModelSource, 'local_api'>;
  model?: string;
  effort: CodexReasoningEffort;
}

interface Entry {
  choice: Readonly<OwnerModelChoice>;
  current: () => boolean;
}

// Config identity separates daemon instances, including independent fixtures. The
// symbol survives in-process object spreads but cannot be forged in JSON or SSE.
const selections = new WeakMap<Config, Map<string, Entry>>();
const selection = Symbol('owner-codex-model');
type SelectedTurn = StreamChatParams & { [selection]?: { key: string; entry: Entry } };
export function ownerModelKey(sessionId: string, chatId: string, userId: string): string {
  return JSON.stringify([sessionId, chatId, userId]);
}

function turnKey(params: StreamChatParams): string | undefined {
  if (params.sourceChannelType !== 'feishu' || !params.sourceChatId || !params.sourceUserId || !params.sessionId
    || !/^om_[a-zA-Z0-9_-]{1,120}$/u.test(params.sourceMessageId || '') || params.interactionMode === 'classifier'
    || (params.interactionMode === 'response_only' && !params.standaloneAdvice)) return;
  return ownerModelKey(params.sessionId, params.sourceChatId, params.sourceUserId);
}

export function ownerModelAvailable(config: Config): boolean { return selections.has(config); }
export function ownerModelChoice(config: Config, key: string): Readonly<OwnerModelChoice> | undefined {
  const entries = selections.get(config);
  const entry = entries?.get(key);
  if (entry?.current()) return entry.choice;
  entries?.delete(key);
}

/** Called under the original private session's lock, after confirmation. */
export function changeOwnerModel(config: Config, key: string, choice: OwnerModelChoice | undefined, current: () => boolean): void {
  const entries = selections.get(config);
  if (!entries || !current()) throw new Error('owner_model_inactive');
  if (!choice) { entries.delete(key); return; }
  for (const [id, old] of entries) if (!old.current()) entries.delete(id);
  entries.set(key, { choice: Object.freeze({ ...choice }), current });
}

/** Mark a turn without selecting, reordering or starting any provider. */
export function withOwnerModelSelection(config: Config, provider: LLMProvider): LLMProvider {
  const entries = new Map<string, Entry>();
  selections.set(config, entries);
  return { streamChat(params) {
    const key = turnKey(params);
    const entry = key && entries.get(key);
    if (!key || !entry) return provider.streamChat(params);
    if (!entry.current()) { entries.delete(key); return provider.streamChat(params); }
    const marked: SelectedTurn = { ...params, [selection]: { key, entry } };
    return provider.streamChat(marked);
  } };
}

export function ownerModelForTurn(params: SelectedTurn): Readonly<OwnerModelChoice> | undefined {
  const tag = params[selection];
  if (tag && tag.key === turnKey(params) && tag.entry.current()) return tag.entry.choice;
}
