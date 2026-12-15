import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { test } from 'node:test';
import { runPrefabInventory } from '../offline-inventory';

test('reports missing and malformed GUIDs separately, and labels a bounded scan as partial', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prefab-inventory-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const assets = path.join(root, 'Assets');
  fs.mkdirSync(assets);
  for (const name of ['A', 'B', 'C']) fs.writeFileSync(path.join(assets, name + '.prefab'), 'example');
  const guid = 'DEADBEEF'.repeat(4);
  fs.writeFileSync(path.join(assets, 'A.prefab.meta'), `fileFormatVersion: 2\r\nguid: ${guid}\r\n`);
  fs.writeFileSync(path.join(assets, 'C.prefab.meta'), `guid: ${guid}\nguid: ${guid}\n`);
  const scan = (args: Record<string, unknown>) => runPrefabInventory(root, 'scan_unity_prefab_inventory', args);
  assert.deepEqual(scan({ limit: 2 }), {
    source: 'project_files', folder: 'Assets', count: 2, complete: false,
    prefabs: [
      { path: 'Assets/A.prefab', guid: guid.toLowerCase(), meta: 'ok' },
      { path: 'Assets/B.prefab', guid: null, meta: 'missing' },
    ],
  });
  assert.deepEqual(scan({ path_contains: '/c.PREFAB' }), {
    source: 'project_files', folder: 'Assets', count: 1, complete: true,
    prefabs: [{ path: 'Assets/C.prefab', guid: null, meta: 'invalid' }],
  });
  for (const folder_path of ['Assets/..', 'Assets/Hidden.', 'C:/Assets', 'Assets\\Bad', 'Assets/./Nested', 'Assets/CON']) {
    assert.throws(() => scan({ folder_path }), /folder_path must be under Assets/u);
  }
  fs.mkdirSync(path.join(root, 'outside'));
  fs.writeFileSync(path.join(root, 'outside', 'D.prefab'), 'outside project');
  fs.symlinkSync(path.join(root, 'outside'), path.join(assets, 'Link'), 'junction');
  assert.throws(() => scan({ folder_path: 'Assets/Link' }), /Assets folder is unavailable/u);
  assert.equal(scan({ limit: 3 }).complete, true);
});

test('export emits one exclusive attachment and rejects caller-selected output paths', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prefab-inventory-export-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const assets = path.join(root, 'Assets');
  const artifact_root = path.join(root, 'artifacts');
  fs.mkdirSync(assets);
  fs.mkdirSync(artifact_root);
  fs.writeFileSync(path.join(assets, 'A.prefab'), 'example');
  const run = (args: Record<string, unknown>) => runPrefabInventory(root, 'export_unity_prefab_inventory', args);
  assert.throws(() => run({}), /Runtime artifact directory/u);
  assert.throws(() => run({ artifact_root, output_path: '../other.json' }), /Unexpected inventory argument/u);
  const file = path.join(artifact_root, 'unity-prefab-inventory.json');
  assert.deepEqual(run({ artifact_root }), { source: 'project_files', folder: 'Assets', count: 1, complete: true, files: [file] });
  const original = fs.readFileSync(file);
  assert.deepEqual(JSON.parse(original.toString('utf8')).prefabs, [{ path: 'Assets/A.prefab', guid: null, meta: 'missing' }]);
  assert.throws(() => run({ artifact_root }), /Failed to write inventory/u);
  assert.deepEqual(fs.readFileSync(file), original);
});
