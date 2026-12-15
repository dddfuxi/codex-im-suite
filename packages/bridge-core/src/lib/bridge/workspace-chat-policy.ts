import { createHash } from 'node:crypto';
import { isAbsoluteProjectPath, type RegisteredProject } from '@codex-im-suite/contracts';
import { ChoicePromptRegistry } from './application/choice-prompts.js';
import type { ChannelAddress, ChannelBinding } from './types.js';

export type WorkspaceChatCommand =
  | { kind: 'list' }
  | { kind: 'switch'; target: string };

export interface WorkspaceChatCatalogEntry {
  index: number;
  project: RegisteredProject;
  current: boolean;
}

function normalizeChatText(value: string): string {
  return value
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\uFEFF]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

function unquoteTarget(value: string): string {
  return value.trim().replace(/^["'“”‘’]|["'“”‘’]$/gu, '').trim();
}

/**
 * 仅识别明确的工作区管理表达，避免普通项目讨论被确定性入口误拦截。
 */
export function parseWorkspaceChatCommand(rawText: string): WorkspaceChatCommand | null {
  // Spaces and Unicode width are significant in a registered path.
  const source = /[\\/]/u.test(rawText) ? rawText.trim() : normalizeChatText(rawText).replace(/[。！？!?]+$/gu, '');
  const text = source.trim()
    .replace(/^(?:我想要?|我要|我需要|请|麻烦)(?:帮我)?\s*|^帮我\s*/u, '');
  if (!text) return null;

  if (
    /^(?:列出|查看|显示|查询|看看)(?:一下)?(?:当前)?(?:可用|已注册)?(?:的)?工作区(?:列表)?$/u.test(text)
    || /^(?:当前)?(?:有哪些|有什么)(?:可用|已注册)?(?:的)?工作区$/u.test(text)
    || /^(?:当前)?工作区(?:列表|切换|有哪些|有什么)?$/u.test(text)
    || /^(?:选择|切换|更换|管理|切换到)(?:一下)?\s*(?:当前)?工作(?:区|目录|路径)(?:列表)?$/u.test(text)
  ) {
    return { kind: 'list' };
  }

  const switchPatterns = [
    /^(?:把|将)?(?:当前(?:会话)?(?:的)?)?工作(?:区|目录|路径)\s*(?:切换|切|改|绑定)(?:到|为|成)\s*(.+)$/u,
    /^(?:切换|更换|选择|切|进入|使用)(?:一下)?\s*(?:到\s*)?(?:当前)?工作(?:区|目录|路径)\s*(?:到|为|成|:|：)?\s*(.+)$/u,
    /^(?:切换|更换|切)(?:一下)?\s*(?:到|为|成)\s*(.+?)\s*(?:的)?工作(?:区|目录|路径)$/u,
  ];
  for (const pattern of switchPatterns) {
    const match = text.match(pattern);
    const target = match && unquoteTarget(match[1]);
    if (target) return { kind: 'switch', target };
  }

  return null;
}

function comparePath(value: string): string {
  return /^[a-z]:[\\/]/iu.test(value)
    ? value.replace(/\//gu, '\\').replace(/\\+$/gu, '').toLowerCase()
    : value.replace(/\/+$/gu, '') || '/';
}

export function buildWorkspaceChatCatalog(
  projects: readonly RegisteredProject[],
  currentWorkingDirectory?: string,
): WorkspaceChatCatalogEntry[] {
  const currentPath = currentWorkingDirectory ? comparePath(currentWorkingDirectory) : '';
  return projects
    .filter((project) => project.enabled)
    .slice()
    .sort((left, right) => (
      left.displayName.localeCompare(right.displayName, 'zh-CN')
      || left.id.localeCompare(right.id)
    ))
    .map((project, index) => ({
      index: index + 1,
      project,
      current: Boolean(currentPath) && comparePath(project.workspaceRoot) === currentPath,
    }));
}

export type WorkspaceTargetResolution =
  | { kind: 'resolved'; entry: WorkspaceChatCatalogEntry }
  | { kind: 'ambiguous'; entries: WorkspaceChatCatalogEntry[] }
  | { kind: 'not_found' };

/**
 * A persistent switch requires a unique registered target. A substring is not a project identity.
 */
export function resolveWorkspaceChatTarget(
  catalog: readonly WorkspaceChatCatalogEntry[],
  rawTarget: string,
): WorkspaceTargetResolution {
  const literal = unquoteTarget(rawTarget);
  const target = isAbsoluteProjectPath(literal) ? literal : normalizeChatText(literal);
  if (!target) return { kind: 'not_found' };

  const number = /^(?:第\s*|#)?([1-9]\d*)(?:\s*[个号])?$/u.exec(target)?.[1];
  const normalizedTarget = target.toLowerCase();
  const exact = isAbsoluteProjectPath(target)
    ? catalog.filter(({ project }) => comparePath(project.workspaceRoot) === comparePath(literal))
    : catalog.filter(({ project, index }) => (number !== undefined && index === Number(number))
      || project.id === normalizedTarget || normalizeChatText(project.displayName).toLowerCase() === normalizedTarget);
  if (exact.length === 1) return { kind: 'resolved', entry: exact[0] };
  if (exact.length > 1) return { kind: 'ambiguous', entries: exact };

  return { kind: 'not_found' };
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function workspaceBindingKey(binding: ChannelBinding): string {
  return digest([binding.channelType, binding.chatId, binding.chatType, binding.id,
    binding.codepilotSessionId, binding.workingDirectory, binding.toolingFingerprint]);
}

/** The wire button contains only a stable ID. Keep a one-use choice grant behind the
 * platform receipt, scoped to the latest card per actor and to this adapter instance. */
export class WorkspaceSelectionCards {
  private readonly cards = new Map<string, {
    messageId: string;
    choices: ChoicePromptRegistry;
    buttons: Map<string, string>;
  }>();

  constructor(private readonly now = Date.now) {}

  remember(address: ChannelAddress, bindingKey: string, messageId: string, projects: readonly RegisteredProject[]): void {
    if (!address.userId || !messageId || !projects.length) return;
    const actor = digest([address.channelType, address.chatId, address.userId]);
    const choices = new ChoicePromptRegistry({ now: this.now });
    const result = choices.register({
      ...address, sessionId: bindingKey, prompt: '',
      choicePrompt: { options: projects.map(project => ({ label: project.id, description: digest(project) })) },
    });
    this.cards.delete(actor);
    if (this.cards.size >= 512) this.cards.delete(this.cards.keys().next().value!);
    this.cards.set(actor, {
      messageId, choices, buttons: new Map(result.options.map(option => [option.label, option.callbackData])),
    });
  }

  consume(address: ChannelAddress, binding: ChannelBinding, messageId: string, projectId: string, project?: RegisteredProject): boolean {
    const actor = digest([address.channelType, address.chatId, address.userId]);
    const card = this.cards.get(actor);
    const callback = card?.buttons.get(projectId);
    if (!card || card.messageId !== messageId || !callback) return false;
    this.cards.delete(actor);
    const grant = card.choices.consume(callback, address);
    return !!project && grant.kind === 'resolved' && grant.sessionId === workspaceBindingKey(binding)
      && grant.option.label === project.id && grant.option.description === digest(project);
  }
}
