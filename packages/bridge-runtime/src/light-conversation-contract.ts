/** Tool-free coordinator output; route labels never authorize an action. */
export interface LightConversationDecision {
  action: 'reply' | 'delegate' | 'clarify';
  intent: 'light_chat' | 'task' | 'ambiguous';
  reply: string;
  reason: string;
  confidence: number;
}

export const LIGHT_CONVERSATION_COORDINATOR_RESPONSE_SCHEMA = {
  type: 'object', additionalProperties: false,
  properties: {
    action: { type: 'string', enum: ['reply', 'delegate', 'clarify'] },
    intent: { type: 'string', enum: ['light_chat', 'task', 'ambiguous'] },
    reply: { type: 'string', maxLength: 4000 },
    reason: { type: 'string', maxLength: 800 },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
  },
  required: ['action', 'intent', 'reply', 'reason', 'confidence'],
} as const;
