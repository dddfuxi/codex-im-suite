import type { OwnerProjectRequest } from 'claude-to-im/host';
import type { Config } from '../config.js';
import type { JsonFileStore } from '../store.js';
import type { SkillLifecycleService } from '../skill-lifecycle.js';
import type { SkillRegistry } from '../skill-registry.js';

export interface PanelContext {
  root: string;
  config: Config;
  store: JsonFileStore;
  lifecycle: SkillLifecycleService;
  registry: SkillRegistry;
  request: OwnerProjectRequest;
  signal: AbortSignal;
  valid: () => boolean;
  restartIdle?: () => Promise<boolean>;
  control: (command: string, payload?: Record<string, unknown>) => Promise<unknown>;
}

export interface PanelPage {
  title: string;
  text: string;
  actions?: { label: string; command: string }[];
  confirmLabel?: string;
  /** Only the original, short-lived, verified Feishu receipt can invoke this closure. */
  commit?: (live: PanelContext) => Promise<PanelPage>;
}
