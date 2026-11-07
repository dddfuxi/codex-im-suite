import type {
  CodexModelCatalogContract,
  CodexModelOptionContract,
  PanelSettingsStateContract,
} from '@codex-im-suite/contracts/panel-settings';

export type ModelCatalogSource = 'official' | 'external_api' | 'local_api';
type ModelCatalogSettings = Pick<PanelSettingsStateContract,
  'localAiKind' | 'localAiBaseUrl' | 'localAiApiKeySet' | 'localAiApiKeyMasked' | 'localAiApiKeyAction'
  | 'codexBaseUrl' | 'codexApiKeySet' | 'codexApiKeyMasked' | 'codexApiKeyAction'>;

export interface ModelCatalogQueryState {
  requestId: number;
  requestKey: string;
  phase: 'idle' | 'loading' | 'ready' | 'empty' | 'error';
  catalog?: CodexModelCatalogContract;
  error: string;
}

export type ModelCatalogQueryEvent =
  | { type: 'loading'; requestId: number; requestKey: string }
  | { type: 'received'; requestId: number; requestKey: string; catalog: CodexModelCatalogContract }
  | { type: 'failed'; requestId: number; requestKey: string; error: string };

export const initialModelCatalogQuery: ModelCatalogQueryState = {
  requestId: 0, requestKey: '', phase: 'idle', error: '',
};

/** A slow response from a previous source must never replace the current source's catalog. */
export function reduceModelCatalogQuery(
  state: ModelCatalogQueryState,
  event: ModelCatalogQueryEvent,
): ModelCatalogQueryState {
  if (event.type === 'loading') {
    if (event.requestId <= state.requestId) return state;
    return { requestId: event.requestId, requestKey: event.requestKey, phase: 'loading', error: '' };
  }
  if (event.requestId !== state.requestId || event.requestKey !== state.requestKey) return state;
  if (event.type === 'failed') return { ...state, phase: 'error', error: event.error, catalog: undefined };
  if (event.catalog.protocol !== 'cti-codex-model-catalog/v1') {
    return { ...state, phase: 'error', error: '模型目录格式不受支持，请刷新后重试。', catalog: undefined };
  }
  const phase = event.catalog.status === 'error'
    ? 'error'
    : availableModelOptions(event.catalog).length ? 'ready' : 'empty';
  return { ...state, phase, catalog: event.catalog, error: event.catalog.error || '' };
}

/** Only provider-discovered, visible models belong in the available-model picker. */
export function availableModelOptions(catalog: CodexModelCatalogContract | undefined): CodexModelOptionContract[] {
  if (!catalog || catalog.status === 'error') return [];
  const byId = new Map<string, CodexModelOptionContract>();
  for (const item of catalog.models ?? []) {
    const id = item.id.trim();
    if (!id || item.hidden || byId.has(id)) continue;
    byId.set(id, { ...item, id, displayName: item.displayName.trim() || id });
  }
  return [...byId.values()].sort((left, right) => Number(right.isDefault) - Number(left.isDefault)
    || left.displayName.localeCompare(right.displayName));
}

/** The query uses saved configuration. Secret values never enter the key or a browser preference. */
export function modelCatalogConfigurationKey(source: ModelCatalogSource, settings: ModelCatalogSettings): string {
  return JSON.stringify(source === 'official'
    ? [source]
    : source === 'local_api'
      ? [source, settings.localAiKind, settings.localAiBaseUrl.trim(), settings.localAiApiKeySet, settings.localAiApiKeyMasked]
      : [source, settings.codexBaseUrl.trim(), settings.codexApiKeySet, settings.codexApiKeyMasked]);
}

export function modelCatalogConfigurationChanged(
  source: ModelCatalogSource,
  draft: ModelCatalogSettings,
  saved: ModelCatalogSettings,
): boolean {
  return modelCatalogConfigurationKey(source, draft) !== modelCatalogConfigurationKey(source, saved)
    || (source === 'local_api' && draft.localAiApiKeyAction !== 'keep')
    || (source === 'external_api' && draft.codexApiKeyAction !== 'keep');
}

/** Keep a user's existing effort even when a newly selected model declares a different set. */
export function modelReasoningOptions(model: CodexModelOptionContract | undefined, currentEffort: string): string[] {
  const declared = [...new Set(model?.supportedReasoningEfforts.map((effort) => effort.trim()).filter(Boolean) ?? [])];
  const options = declared.length ? declared : ['minimal', 'low', 'medium', 'high', 'xhigh'];
  return currentEffort && !options.includes(currentEffort) ? [currentEffort, ...options] : options;
}
