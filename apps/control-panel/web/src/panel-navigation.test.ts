import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  panelNavigation,
  dailyPages, dailyParent, initialPanelMode, panelPageMeta, panelPageAvailable,
  resolveLegacyServiceTab,
  resolvePageId,
} from './panel-navigation.js';

describe('panel navigation', () => {
  it('groups pages into the four confirmed domains', () => {
    assert.deepEqual(panelNavigation.map((group) => group.id), ['run', 'robot', 'capability', 'governance']);
    assert.deepEqual(panelNavigation[0].pages, ['overview', 'sessions', 'scheduledTasks', 'services', 'blueprint']);
    assert.deepEqual(panelNavigation[1].pages, ['botFleet', 'architecture', 'prompts', 'memory']);
    assert.deepEqual(panelNavigation[2].pages, ['skills', 'mcp', 'modelsPlugins']);
    assert.deepEqual(panelNavigation[3].pages, ['permissions', 'logs', 'settings']);
  });

  it('keeps extension deep links and exposes the fleet only on the local desktop', () => {
    assert.equal(dailyPages.filter(page => panelPageAvailable(page, false)).length, 8);
    assert.equal(panelPageAvailable('botFleet', false), false);
    assert.ok(dailyPages.includes('botFleet') && panelPageAvailable('botFleet', true));
    assert.equal(initialPanelMode('daily', resolvePageId('#botFleet')), 'daily');
    assert.equal(dailyParent('modelsPlugins'), 'skills');
    assert.equal(initialPanelMode('daily', 'logs'), 'professional');
    assert.equal(initialPanelMode(null, 'overview'), 'daily');
    assert.equal(initialPanelMode('professional', 'sessions'), 'professional');
    assert.deepEqual(panelNavigation.flatMap(group => [...group.pages]).sort(), Object.keys(panelPageMeta).sort());
    assert.ok(dailyPages.includes('services') && dailyPages.includes('memory'));
    assert.equal(resolvePageId('#release'), 'overview');
    assert.equal(resolvePageId('constructor'), 'overview');
  });

  it('redirects legacy ids without losing the service subview intent', () => {
    assert.equal(resolvePageId('extensions'), 'skills');
    assert.equal(resolvePageId('nodes'), 'services');
    assert.equal(resolvePageId('executors'), 'services');
    assert.equal(resolvePageId('memory'), 'memory');
    assert.equal(resolvePageId('scheduledTasks'), 'scheduledTasks');
    assert.equal(resolvePageId('unknown'), 'overview');
    assert.equal(resolveLegacyServiceTab('nodes'), 'nodes');
    assert.equal(resolveLegacyServiceTab('executors'), 'executors');
    assert.equal(resolveLegacyServiceTab('services'), 'services');
  });
});
