/**
 * Channel Router - resolves IM addresses to CodePilot sessions.
 *
 * When a message arrives from an IM channel, the router finds or creates
 * the corresponding ChannelBinding (and underlying chat_session).
 */

import type { ChannelAddress, ChannelBinding, ChannelType } from './types.js';
import { getBridgeContext } from './context.js';
import { permitsBoundWorkspace } from './workspace-registry-access.js';

function getCurrentFingerprints(): { bridgeFingerprint: string; toolingFingerprint: string } {
  const { store } = getBridgeContext();
  return {
    bridgeFingerprint: store.getSetting('bridge_runtime_fingerprint') || '',
    toolingFingerprint: store.getSetting('bridge_tooling_fingerprint') || '',
  };
}

function getDefaultWorkingDirectory(): string {
  const { store } = getBridgeContext();
  return store.getSetting('bridge_default_work_dir') || process.env.HOME || '';
}

function getSessionIdleFreshMs(): number {
  const fallback = 12 * 60 * 60 * 1000;
  return Math.max(5 * 60 * 1000, Number.parseInt(process.env.CTI_SESSION_IDLE_FRESH_MS || `${fallback}`, 10) || fallback);
}

function shouldRotateIdleBinding(existing: ChannelBinding): boolean {
  const updatedAtMs = Date.parse(existing.updatedAt || '');
  if (!Number.isFinite(updatedAtMs)) return false;
  return (Date.now() - updatedAtMs) > getSessionIdleFreshMs();
}

/** Identity only: an Owner can select a new project even when the old folder disappeared. */
export function hasCurrentBindingSession(existing: ChannelBinding): boolean {
  const { toolingFingerprint } = getCurrentFingerprints();
  const session = getBridgeContext().store.getSession(existing.codepilotSessionId);
  return !!session && existing.active && !shouldRotateIdleBinding(existing)
    && (!toolingFingerprint || existing.toolingFingerprint === toolingFingerprint);
}

/** A callback may not resume work in a replacement session or fallback workspace. */
export function canResumeBinding(existing: ChannelBinding): boolean {
  const { store } = getBridgeContext();
  const workingDirectory = existing.workingDirectory || store.getSession(existing.codepilotSessionId)?.working_directory;
  return hasCurrentBindingSession(existing) && !!workingDirectory && permitsBoundWorkspace(store, workingDirectory);
}

function rebindToFreshSession(existing: ChannelBinding, workingDirectoryOverride?: string): ChannelBinding {
  const { store } = getBridgeContext();
  const currentSession = store.getSession(existing.codepilotSessionId);
  const workingDirectory = workingDirectoryOverride
    || existing.workingDirectory
    || currentSession?.working_directory
    || getDefaultWorkingDirectory();
  const model = existing.model || currentSession?.model || '';

  const session = store.createSession(
    `Bridge: ${existing.chatId}`,
    model,
    currentSession?.system_prompt,
    workingDirectory,
    existing.mode,
  );

  if (currentSession?.provider_id) {
    store.updateSessionProviderId(session.id, currentSession.provider_id);
  }

  const { bridgeFingerprint, toolingFingerprint } = getCurrentFingerprints();
  return store.upsertChannelBinding({
    channelType: existing.channelType,
    chatId: existing.chatId,
    displayName: existing.displayName,
    chatType: existing.chatType,
    codepilotSessionId: session.id,
    sdkSessionId: '',
    workingDirectory,
    model,
    mode: existing.mode,
    bridgeFingerprint,
    toolingFingerprint,
  });
}

function enforceWorkspacePolicy(existing: ChannelBinding): ChannelBinding {
  const currentSession = getBridgeContext().store.getSession(existing.codepilotSessionId);
  const workingDirectory = existing.workingDirectory || currentSession?.working_directory || '';
  if (!workingDirectory || permitsBoundWorkspace(getBridgeContext().store, workingDirectory)) {
    return existing;
  }
  return rebindToFreshSession(existing, getDefaultWorkingDirectory());
}

function refreshBindingForRuntimeChanges(existing: ChannelBinding): ChannelBinding {
  const { store } = getBridgeContext();
  const { bridgeFingerprint, toolingFingerprint } = getCurrentFingerprints();
  const toolingChanged = !!toolingFingerprint && existing.toolingFingerprint !== toolingFingerprint;
  if (toolingChanged) {
    return rebindToFreshSession(existing);
  }

  const bridgeChanged = !!bridgeFingerprint && existing.bridgeFingerprint !== bridgeFingerprint;
  if (bridgeChanged || !existing.bridgeFingerprint || !existing.toolingFingerprint) {
    store.updateChannelBinding(existing.id, {
      sdkSessionId: '',
      bridgeFingerprint: bridgeFingerprint || existing.bridgeFingerprint,
      toolingFingerprint: toolingFingerprint || existing.toolingFingerprint,
    });
    return store.getChannelBinding(existing.channelType, existing.chatId) ?? existing;
  }

  return existing;
}

/**
 * Resolve an inbound address to a ChannelBinding.
 * If no binding exists, auto-creates a new session and binding.
 */
export function resolve(address: ChannelAddress): ChannelBinding {
  const { store } = getBridgeContext();
  const existing = store.getChannelBinding(address.channelType, address.chatId);
  if (existing) {
    const session = store.getSession(existing.codepilotSessionId);
    const keepProject = getBridgeContext().ownerDevelopment && existing.channelType === 'feishu' && existing.chatType === 'p2p' && existing.active;
    if (keepProject) {
      // A session can disappear independently of its binding. Only refresh the
      // conversation identity, never substitute the default project. An invalid
      // directory remains blocked by the manager but the picker needs a live ID.
      if (!existing.workingDirectory) return existing;
      if (!session) return rebindToFreshSession(existing, existing.workingDirectory);
      if (!permitsBoundWorkspace(store, existing.workingDirectory)) {
        return hasCurrentBindingSession(existing) ? existing : rebindToFreshSession(existing, existing.workingDirectory);
      }
    }
    if (session) {
      const checked = keepProject ? existing : enforceWorkspacePolicy(existing);
      if (checked !== existing) return checked;
      if (shouldRotateIdleBinding(existing)) return rebindToFreshSession(existing);
      return refreshBindingForRuntimeChanges(existing);
    }
    return createBinding(address);
  }
  return createBinding(address);
}

/**
 * Create a new binding with a fresh CodePilot session.
 */
export function createBinding(
  address: ChannelAddress,
  workingDirectory?: string,
): ChannelBinding {
  const { store } = getBridgeContext();
  const defaultCwd = workingDirectory
    || getDefaultWorkingDirectory();
  const defaultModel = store.getSetting('bridge_default_model') || '';
  const defaultProviderId = store.getSetting('bridge_default_provider_id') || '';
  const { bridgeFingerprint, toolingFingerprint } = getCurrentFingerprints();

  const displayName = address.displayName || address.chatId;
  const session = store.createSession(
    `Bridge: ${displayName}`,
    defaultModel,
    undefined,
    defaultCwd,
    'code',
  );

  if (defaultProviderId) {
    store.updateSessionProviderId(session.id, defaultProviderId);
  }

  return store.upsertChannelBinding({
    channelType: address.channelType,
    chatId: address.chatId,
    displayName: address.displayName,
    chatType: address.chatType,
    codepilotSessionId: session.id,
    sdkSessionId: '',
    workingDirectory: defaultCwd,
    model: defaultModel,
    mode: 'code',
    bridgeFingerprint,
    toolingFingerprint,
  });
}

/**
 * Bind an IM chat to an existing CodePilot session.
 */
export function bindToSession(
  address: ChannelAddress,
  codepilotSessionId: string,
): ChannelBinding | null {
  const { store } = getBridgeContext();
  const session = store.getSession(codepilotSessionId);
  if (!session) return null;
  const { bridgeFingerprint, toolingFingerprint } = getCurrentFingerprints();

  return store.upsertChannelBinding({
    channelType: address.channelType,
    chatId: address.chatId,
    displayName: address.displayName,
    chatType: address.chatType,
    codepilotSessionId,
    workingDirectory: session.working_directory,
    model: session.model,
    bridgeFingerprint,
    toolingFingerprint,
  });
}

/**
 * Update properties of an existing binding.
 */
export function updateBinding(
  id: string,
  updates: Partial<Pick<ChannelBinding, 'sdkSessionId' | 'workingDirectory' | 'model' | 'mode' | 'active' | 'bridgeFingerprint' | 'toolingFingerprint'>>,
): void {
  getBridgeContext().store.updateChannelBinding(id, updates);
}

/**
 * List all bindings, optionally filtered by channel type.
 */
export function listBindings(channelType?: ChannelType): ChannelBinding[] {
  return getBridgeContext().store.listChannelBindings(channelType);
}
