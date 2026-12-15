import type {
  DecisionAnswerContract,
  DecisionQuestionContract,
  DecisionResultContract,
} from '@codex-im-suite/contracts';

export type { DecisionQuestionType } from '@codex-im-suite/contracts';
export type DecisionQuestion = DecisionQuestionContract;
export type DecisionAnswer = DecisionAnswerContract;
/** The in-process Host has no wire envelope; renderers add the wire protocol. */
export type DecisionResult = Omit<DecisionResultContract, 'protocol'>;

export interface DecisionRequest {
  state: string;
  questions: DecisionQuestion[];
  signal?: AbortSignal;
}

export interface DecisionProviderHost {
  readonly kind: 'jev' | 'custom';
  evaluate(input: DecisionRequest): Promise<DecisionResult | null>;
}

export interface DecisionQuestionPlanningFailure {
  errorCode: 'timeout' | 'cancelled' | 'provider_error' | 'invalid_output';
}

export type SpeechReplyPolicy = 'explicit_or_inbound_audio' | 'explicit_only';
export type SpeechReplyPreference = 'on' | 'off';

export interface SpeechSynthesisIdentity {
  ttsModelId: string;
  modelRevision: string;
  voiceProfileId: string | null;
}

/** Receipts are Runtime evidence, never model-authored delivery directives. */
export interface SpeechTranscriptReceipt {
  protocol: 'cti-speech-transcript/v1';
  attachmentId: string;
  text: string;
  model: string;
  language: string;
  mediaType?: string;
  durationMs?: number;
  relation: 'current_message' | 'native_reply';
  requestMessageId: string;
  sourceMessageId: string;
  fileSha256: string;
  validated: true;
}

export interface SpeechSynthesisReceipt extends SpeechSynthesisIdentity {
  protocol: 'cti-speech-synthesis/v1';
  path: string;
  mediaType: string;
  format: 'opus';
  durationMs: number;
  textSha256: string;
  fileSha256: string;
  validated: true;
  peakVramMiB?: number;
  generationStatus: 'generated';
  deliveryStatus: 'not_sent';
  speakerSimilarityStatus: 'passed' | 'not_verified' | 'not_applicable';
  speakerSimilarity?: number;
  speakerSimilarityThreshold?: number;
  speakerSimilarityPassed?: true;
}

export interface SpeechReferenceVoiceImportReceipt {
  protocol: 'cti-speech-reference-voice-import/v1';
  voiceProfileId: string;
  requestMessageId: string;
  sourceMessageId: string;
  fileKey: string;
  attachmentId: string;
  fileSha256: string;
  authorizationExpiresAt: string;
  registrationStatus: 'registered';
  speakerSimilarityStatus: 'not_verified';
  validated: true;
}

export interface SingingSynthesisReceipt {
  protocol: 'cti-singing-synthesis/v1';
  path: string;
  mediaType: 'audio/ogg; codecs=opus';
  format: 'opus';
  durationMs: number;
  requestSha256: string;
  fileSha256: string;
  validated: true;
  voiceProfileId?: string;
  peakVramMiB?: number;
  generationStatus: 'generated';
  deliveryStatus: 'not_sent';
  speakerSimilarityStatus: 'passed' | 'not_applicable';
  speakerSimilarity?: number;
  speakerSimilarityThreshold?: number;
  speakerSimilarityPassed?: true;
  lyricsAlignmentStatus: 'passed';
  lyricsAlignment: number;
  lyricsAlignmentThreshold: number;
  lyricsAlignmentPassed: true;
}
