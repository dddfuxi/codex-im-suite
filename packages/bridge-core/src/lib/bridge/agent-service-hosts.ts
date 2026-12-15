import type {
  AgentCardProgressSnapshot, AgentCollaborationMode, AgentCollaborationWorkflowNode, AgentPromptSection,
} from '@codex-im-suite/contracts';
import type { PanelSettingChangeContract, PanelSettingsSnapshotContract, PanelSettingsUpdateReceiptContract } from '@codex-im-suite/contracts/panel-settings';
import type { TurnEvidenceEnvelope, TurnFocusDecision } from './turn-context.js';
import type { FeishuCardHeroImage } from './types.js';

export interface AgentCollaborationTurnInput {
  sessionId: string;
  turnId: string;
  currentText: string;
  hasAttachments: boolean;
  memoryIntentCandidate: boolean;
  envelope: TurnEvidenceEnvelope;
  focus: TurnFocusDecision;
  abortSignal?: AbortSignal;
  onProgress?: (snapshot: AgentCardProgressSnapshot) => void;
}
export interface AgentCollaborationTurnResult {
  mode: AgentCollaborationMode;
  runId?: string;
  status: 'skipped' | 'fallback' | 'assisted' | 'shadowed';
  triggerReason: string;
  promptSections: AgentPromptSection[];
}
export interface AgentCollaborationCompletionInput {
  runId: string;
  status: 'succeeded' | 'failed' | 'cancelled';
  tokenUsage?: AgentCollaborationWorkflowNode['tokenUsage'];
  answerSummary?: string;
  errorCode?: string;
}
export interface AgentCollaborationHost {
  prepareTurn(input: AgentCollaborationTurnInput): Promise<AgentCollaborationTurnResult>;
  markPrimaryStarted(runId: string): void;
  markPrimaryCompleted(input: AgentCollaborationCompletionInput): void;
  completeTurn(input: AgentCollaborationCompletionInput): void;
  linkWorkflowRun(runId: string, workflowRunId: string): void;
}

export interface ChoicePromptStateEntrySnapshot {
  nonce: string;
  channelType: string;
  chatId: string;
  sessionId: string;
  userId?: string;
  prompt: string;
  title?: string;
  options: { label: string; description?: string }[];
  flowMode?: 'continuous';
  flowId?: string;
  continuationGroupMode?: 'vote' | 'claim' | 'parallel';
  continuationParticipantKey?: string;
  choiceSession: {
    mode: 'single_user' | 'vote' | 'claim' | 'parallel';
    audience: 'initiator' | 'participant' | 'chat_members';
    state: 'active';
    durationSeconds?: number;
    allowChange?: boolean;
  };
  openedAt: number;
  closesAt?: number;
  selections: { participantKey: string; optionIndex: number; selectedAt: number }[];
  eligibleParticipantKeys?: string[];
  cardMessageId?: string;
  cardHero?: FeishuCardHeroImage;
  expiresAt: number;
}
export interface ChoicePromptFinalizationSnapshot {
  nonce: string;
  sessionId: string;
  channelType: string;
  chatId: string;
  userId?: string;
  choiceMode: 'vote';
  prompt: string;
  title?: string;
  participantCount: number;
  eligibleParticipantCount?: number;
  tally: { label: string; description?: string; count: number }[];
  winningOptions: { label: string; description?: string; count: number }[];
  finalizationReason: 'deadline' | 'all_participants_selected';
  finalizedAt: number;
  cardMessageId?: string;
  cardHero?: FeishuCardHeroImage;
}
export interface ChoicePromptStateSnapshot {
  protocol: 'cti-choice-prompts/v2';
  updatedAt: string;
  entries: ChoicePromptStateEntrySnapshot[];
  consumed: { nonce: string; expiresAt: number }[];
  finalizations: ChoicePromptFinalizationSnapshot[];
}
export interface ChoicePromptStateHost {
  readSnapshot(): ChoicePromptStateSnapshot | null;
  writeSnapshot(snapshot: ChoicePromptStateSnapshot): void;
}

export interface PanelSettingsActor {
  channelType: string;
  chatId: string;
  userId: string;
  messageId?: string;
  role: 'owner' | 'operator' | 'viewer';
}
export interface PanelSettingsHost {
  list(input: { actor: PanelSettingsActor }): Promise<PanelSettingsSnapshotContract>;
  update(input: {
    actor: PanelSettingsActor;
    changes: PanelSettingChangeContract[];
    expectedVersion?: string;
  }): Promise<PanelSettingsUpdateReceiptContract>;
}
