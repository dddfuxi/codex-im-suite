import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { CodexModelCatalogContract, CodexModelOptionContract, PanelSettingsStateContract } from '@codex-im-suite/contracts/panel-settings';
import {
  availableModelOptions,
  initialModelCatalogQuery,
  modelCatalogConfigurationChanged,
  modelCatalogConfigurationKey,
  modelReasoningOptions,
  reduceModelCatalogQuery,
} from './model-catalog-view-model.js';

const option = (id: string, extra: Partial<CodexModelOptionContract> = {}): CodexModelOptionContract => ({
  id, displayName: id, hidden: false, isDefault: false, inputModalities: [],
  defaultReasoningEffort: '', supportedReasoningEfforts: [], ...extra,
});
const catalog = (models = [option('available')]): CodexModelCatalogContract => ({
  protocol: 'cti-codex-model-catalog/v1', generatedAt: '', status: 'ready', source: 'codex_app_server',
  models, configuredModel: 'manual-model', error: '',
});

describe('model catalog view model', () => {
  it('rejects out-of-order responses after switching source or refreshing', () => {
    const old = reduceModelCatalogQuery(initialModelCatalogQuery, { type: 'loading', requestId: 1, requestKey: 'official' });
    const current = reduceModelCatalogQuery(old, { type: 'loading', requestId: 2, requestKey: 'external' });
    assert.equal(reduceModelCatalogQuery(current, { type: 'received', requestId: 1, requestKey: 'official', catalog: catalog() }), current);
    assert.equal(reduceModelCatalogQuery(current, { type: 'failed', requestId: 1, requestKey: 'official', error: 'late failure' }), current);
    assert.equal(reduceModelCatalogQuery(current, { type: 'received', requestId: 2, requestKey: 'official', catalog: catalog() }), current);
    assert.equal(reduceModelCatalogQuery(current, { type: 'received', requestId: 2, requestKey: 'external', catalog: catalog() }).phase, 'ready');
  });

  it('does not offer hidden or invented configured models, and leaves unknown capabilities unknown', () => {
    const result = availableModelOptions(catalog([
      option('hidden', { hidden: true }), option('z'), option('default', { isDefault: true }), option('z'),
    ]));
    assert.deepEqual(result.map((model) => model.id), ['default', 'z']);
    assert.deepEqual(result[0].inputModalities, []);
    assert.equal(result.some((model) => model.id === 'manual-model'), false);
  });

  it('distinguishes empty directories, provider errors and unsupported responses', () => {
    const loading = reduceModelCatalogQuery(initialModelCatalogQuery, { type: 'loading', requestId: 1, requestKey: 'official' });
    assert.equal(reduceModelCatalogQuery(loading, { type: 'received', requestId: 1, requestKey: 'official', catalog: catalog([]) }).phase, 'empty');
    const failure = reduceModelCatalogQuery(loading, { type: 'received', requestId: 1, requestKey: 'official', catalog: { ...catalog(), status: 'error', error: 'login required' } });
    assert.equal(failure.phase, 'error');
    assert.equal(failure.error, 'login required');
    assert.deepEqual(availableModelOptions(failure.catalog), []);
    assert.equal(reduceModelCatalogQuery(loading, { type: 'received', requestId: 1, requestKey: 'official', catalog: { ...catalog(), protocol: 'unknown' as never } }).phase, 'error');
  });

  it('keeps the current effort without inventing support when a model declares another set', () => {
    assert.deepEqual(modelReasoningOptions(option('m', { supportedReasoningEfforts: ['low', 'high', 'high', 'ultra'] }), 'xhigh'), ['xhigh', 'low', 'high', 'ultra']);
    assert.deepEqual(modelReasoningOptions(option('unknown'), 'custom'), ['custom', 'minimal', 'low', 'medium', 'high', 'xhigh']);
  });

  it('keys discovery by saved provider configuration without carrying a secret or a chosen model', () => {
    const saved = {
      codexBaseUrl: 'https://example.test/v1', codexApiKeySet: true, codexApiKeyMasked: '***1234',
      codexApiKeyAction: 'keep', codexApiKeyValue: 'secret-never-send', codexModel: 'chosen',
      localAiKind: 'ollama', localAiBaseUrl: 'http://127.0.0.1:11434', localAiApiKeySet: false,
      localAiApiKeyMasked: '', localAiApiKeyAction: 'keep',
    } as PanelSettingsStateContract;
    const key = modelCatalogConfigurationKey('external_api', saved);
    assert.doesNotMatch(key, /secret-never-send|chosen/);
    assert.equal(modelCatalogConfigurationChanged('external_api', { ...saved, codexModel: 'manually-entered' } as PanelSettingsStateContract, saved), false);
    assert.equal(modelCatalogConfigurationChanged('external_api', { ...saved, codexBaseUrl: 'https://new.test' }, saved), true);
    assert.equal(modelCatalogConfigurationChanged('external_api', { ...saved, codexApiKeyAction: 'set' }, saved), true);
    assert.equal(modelCatalogConfigurationChanged('local_api', { ...saved, localAiKind: 'lmstudio' }, saved), true);
    assert.equal(modelCatalogConfigurationKey('official', { ...saved, codexBaseUrl: 'https://new.test' }), modelCatalogConfigurationKey('official', saved));
  });
});
