import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { prepareMcpIsolationBundle, mcpIsolationFingerprint, type McpIsolationDefinition } from '../mcp-isolation-bundle.js';

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-mcp-bundle-'));
  t.after(() => { assert(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep)); fs.rmSync(root, { recursive: true, force: true }); });
  fs.writeFileSync(path.join(root, 'server.cjs'), 'module.exports={};', 'utf8');
  const definition: McpIsolationDefinition = { id: 'fixture', cwd: root, environment: {}, spec: {
    schema: 'cti-mcp-isolation/v1', runtime: 'node', entryPoint: 'server/server.cjs', roots: [{ sourceDirectory: root, targetDirectory: 'server' }], arguments: [],
  } };
  return { root, definition };
}
test('MCP bundle inventories a complete dependency tree beyond the former 128-file limit', async t => {
  const f = fixture(t); fs.mkdirSync(path.join(f.root, 'node_modules'));
  for (let i = 0; i < 160; i++) fs.writeFileSync(path.join(f.root, 'node_modules', `dependency-${i}.cjs`), `module.exports=${i};`, 'utf8');
  const bundle = await prepareMcpIsolationBundle(f.definition);
  assert.equal(bundle.toolFiles.length, 161); assert(bundle.toolFiles.every(file => /^[a-f0-9]{64}$/u.test(file.expectedSha256)));
  assert.equal(bundle.fingerprint, mcpIsolationFingerprint(f.definition));
  assert.notEqual(bundle.fingerprint, mcpIsolationFingerprint({ ...f.definition, environment: { EXPLICIT_KEY: 'different' } }));
});
for (const name of ['.env', '.npmrc', 'credentials.json']) test(`MCP bundle fails closed instead of omitting protected dependency ${name}`, async t => {
  const f = fixture(t); fs.writeFileSync(path.join(f.root, name), 'private');
  await assert.rejects(prepareMcpIsolationBundle(f.definition), /protected_or_redirected/);
});
test('MCP bundle rejects absent entries, outside dependencies and cancellation', async t => {
  const f = fixture(t);
  await assert.rejects(prepareMcpIsolationBundle({ ...f.definition, spec: { ...f.definition.spec, entryPoint: 'server/missing.cjs' } }), /entry_missing/);
  await assert.rejects(prepareMcpIsolationBundle({ ...f.definition, spec: { ...f.definition.spec, arguments: [{ bundlePath: 'server/missing.cjs' }] } }), /argument_missing/);
  await assert.rejects(prepareMcpIsolationBundle(f.definition, AbortSignal.abort()), { name: 'AbortError' });
});
test('MCP bundle refuses a hard-linked dependency', { skip: process.platform !== 'win32' }, async t => {
  const f = fixture(t); fs.linkSync(path.join(f.root, 'server.cjs'), path.join(f.root, 'alias.cjs'));
  await assert.rejects(prepareMcpIsolationBundle(f.definition), /file_invalid/);
});
test('MCP bundle preserves nested empty dependency directories and directory arguments with bound inventories', async t => {
  const f = fixture(t); fs.mkdirSync(path.join(f.root, '空目录', 'nested'), { recursive: true });
  f.definition.spec.arguments = [{ bundlePath: 'server/空目录/nested' }];
  const bundle = await prepareMcpIsolationBundle(f.definition);
  assert.equal(bundle.toolFiles.length, 1);
  assert.equal(bundle.toolDirectories.length, 3);
  assert(bundle.toolDirectories.every(directory => /^[a-f0-9]{64}$/u.test(directory.expectedEntriesSha256)));
  const empty = bundle.toolDirectories.find(directory => directory.relativePath.endsWith('/空目录/nested'))!;
  assert.equal(empty.sourcePath, path.join(f.root, '空目录', 'nested'));
  const before = bundle.toolDirectories.find(directory => directory.relativePath.endsWith('/server'))!.expectedEntriesSha256;
  fs.mkdirSync(path.join(f.root, 'another-empty'));
  const changed = await prepareMcpIsolationBundle(f.definition);
  assert.notEqual(changed.toolDirectories.find(directory => directory.relativePath.endsWith('/server'))!.expectedEntriesSha256, before);
});
