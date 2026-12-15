import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { resolveRuntimeCatalogLayout } from '../runtime-catalog-layout.js';

test('installed catalog remains owned by the Runtime when launcher resources come from an explicit suite', (t) => {
  const temp = fs.realpathSync.native(os.tmpdir());
  const fixture = fs.mkdtempSync(path.join(temp, 'cti-catalog-layout-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync.native(fixture)), temp);
    fs.rmSync(fixture, { recursive: true });
  });
  const companion = path.join(fixture, 'development');
  fs.mkdirSync(companion);
  fs.writeFileSync(path.join(companion, 'suite.manifest.json'), '{}');
  for (const toolHome of ['.codex', '.claude']) {
    const installed = path.join(fixture, 'user', toolHome, 'skills', 'claude-to-im');
    fs.mkdirSync(installed, { recursive: true });
    const layout = resolveRuntimeCatalogLayout(installed, companion);
    assert.equal(layout.mcpDirectory, path.join(installed, 'mcp.d'));
    assert.equal(layout.configDirectory, path.join(installed, 'config'));
    assert.equal(layout.resourceRoot, companion);
    assert.equal(resolveRuntimeCatalogLayout(installed, '').resourceRoot, installed);
  }
  const portable = path.join(companion, 'portable');
  const portableRuntime = path.join(portable, 'packages', 'bridge-runtime');
  fs.mkdirSync(portableRuntime, { recursive: true });
  fs.writeFileSync(path.join(portable, 'suite.manifest.json'), '{}');
  fs.writeFileSync(path.join(portable, 'CodexImSuiteControlPanel.exe'), 'fixture');
  const packaged = resolveRuntimeCatalogLayout(portableRuntime, companion);
  assert.equal(packaged.mcpDirectory, path.join(portable, 'config', 'mcp.d'));
  assert.equal(packaged.configDirectory, path.join(portable, 'config'));
  assert.equal(packaged.resourceRoot, portable);
});
