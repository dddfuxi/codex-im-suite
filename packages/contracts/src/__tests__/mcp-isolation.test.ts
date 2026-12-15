import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { MCP_ISOLATION_SCHEMA, parseMcpIsolationSpec } from '../mcp-isolation.js';
import { WINDOWS_ISOLATION_REQUEST_MAX_BYTES, WINDOWS_ISOLATION_TOOL_MAX_FILES } from '../windows-isolation.js';

const spec = { schema: MCP_ISOLATION_SCHEMA, runtime: 'node', entryPoint: 'server/index.cjs',
  roots: [{ sourceDirectory: '${SUITE_ROOT}/server', targetDirectory: 'server' }], arguments: ['literal /v1', { bundlePath: 'server/config.json' }, { workspacePath: 'input/file.txt' }] };
test('MCP isolation contract preserves literal arguments and typed path grants without mutating metadata', () => {
  assert.deepEqual(parseMcpIsolationSpec(spec), spec);
  const parsed = parseMcpIsolationSpec(spec)!; parsed.roots[0].sourceDirectory = 'changed';
  assert.equal(spec.roots[0].sourceDirectory, '${SUITE_ROOT}/server');
  assert.equal(parseMcpIsolationSpec(undefined), undefined);
  assert.equal(parseMcpIsolationSpec({ ...spec, arguments: ['😀'] })!.arguments![0], '😀');
});
test('MCP isolation contract rejects model-style overrides, path escapes, conflicting roots and ambiguous arguments', () => {
  for (const patch of [
    { schema: 'other' }, { runtime: 'host' }, { role: 'owner' }, { entryPoint: '../host.exe' }, { entryPoint: 'other/entry.cjs' },
    { roots: [{ sourceDirectory: 'x', targetDirectory: 'server' }, { sourceDirectory: 'y', targetDirectory: 'SERVER/nested' }] },
    { arguments: [{ bundlePath: 'server/x', workspacePath: 'project/y' }] }, { arguments: [{ bundlePath: 'server/../host' }] },
    { arguments: [{ workspacePath: 'C:/secret' }] }, { arguments: ['\0'] }, { arguments: ['\ud800'] },
  ]) assert.throws(() => parseMcpIsolationSpec({ ...spec, ...patch }), /invalid_mcp_isolation_manifest/);
});
test('MCP isolation only accepts the explicit primary workspace cwd mode', () => {
  const schema = JSON.parse(fs.readFileSync(new URL('../../schemas/mcp-isolation.schema.json', import.meta.url), 'utf8'));
  assert.equal(schema.required.includes('cwdMode'), false);
  assert.equal(parseMcpIsolationSpec(spec)?.cwdMode, undefined);
  assert.equal(parseMcpIsolationSpec({ ...spec, cwdMode: schema.properties.cwdMode.const })?.cwdMode, 'turn_primary');
  for (const cwdMode of [null, '', 'manifest', 'host', '../another-project', 0, {}]) {
    assert.throws(() => parseMcpIsolationSpec({ ...spec, cwdMode }), /invalid_mcp_isolation_manifest/u);
  }
});
test('MCP isolation and native dependency capacity have one shared schema boundary', () => {
  const schema = JSON.parse(fs.readFileSync(new URL('../../schemas/mcp-isolation.schema.json', import.meta.url), 'utf8'));
  assert.equal(schema.$id, MCP_ISOLATION_SCHEMA);
  assert.deepEqual(schema.properties.runtime.enum, ['node', 'powershell', 'executable']);
  assert.equal(schema.additionalProperties, false); assert.equal(schema.properties.roots.maxItems, 16);
  const runtimeIds = schema.properties.toolRuntimeIds;
  assert.equal(runtimeIds.uniqueItems, true); assert.equal(runtimeIds.maxItems, 16);
  assert.equal(schema.required.includes('toolRuntimeIds'), false);
  const pattern = new RegExp(runtimeIds.items.pattern, 'u');
  for (const id of ['python', 'git-2', 'a'.repeat(48), '', 'A', 'a/b', 'a'.repeat(49)]) {
    if (pattern.test(id)) assert.deepEqual(parseMcpIsolationSpec({ ...spec, toolRuntimeIds: [id] })?.toolRuntimeIds, [id]);
    else assert.throws(() => parseMcpIsolationSpec({ ...spec, toolRuntimeIds: [id] }), /invalid_mcp_isolation_manifest/u);
  }
  const native = JSON.parse(fs.readFileSync(new URL('../../schemas/windows-isolation.schema.json', import.meta.url), 'utf8'));
  assert.equal(native.$defs.WindowsIsolationProject.properties.toolFiles.maxItems, WINDOWS_ISOLATION_TOOL_MAX_FILES);
  assert.equal(WINDOWS_ISOLATION_REQUEST_MAX_BYTES, 8 * 1024 ** 2);
});

test('isolated MCP distinguishes legacy PATH from explicit complete supplemental runtime lists', () => {
  assert.equal(parseMcpIsolationSpec(spec)?.toolRuntimeIds, undefined);
  assert.deepEqual(parseMcpIsolationSpec({ ...spec, toolRuntimeIds: [] })?.toolRuntimeIds, []);
  const ids = Array.from({ length: 16 }, (_, index) => `tool-${index}`);
  const parsed = parseMcpIsolationSpec({ ...spec, toolRuntimeIds: ids });
  assert.deepEqual(parsed?.toolRuntimeIds, ids);
  parsed!.toolRuntimeIds!.pop();
  assert.equal(ids.length, 16);
  for (const invalid of [null, 'python', [42], ['git', 'git'], [...ids, 'overflow']]) {
    assert.throws(() => parseMcpIsolationSpec({ ...spec, toolRuntimeIds: invalid }), /invalid_mcp_isolation_manifest/u);
  }
});

test('isolated MCP accepts an optional bounded list of exact read-only tool names', () => {
  const schema = JSON.parse(fs.readFileSync(new URL('../../schemas/mcp-isolation.schema.json', import.meta.url), 'utf8'));
  const field = schema.properties.readOnlyTools;
  assert.equal(schema.required.includes('readOnlyTools'), false);
  assert.equal(parseMcpIsolationSpec(spec)?.readOnlyTools, undefined);
  assert.deepEqual(parseMcpIsolationSpec({ ...spec, readOnlyTools: [] })?.readOnlyTools, []);
  assert.equal(field.uniqueItems, true);
  const names = Array.from({ length: field.maxItems }, (_, index) => `Query_${index}.v-1`);
  const parsed = parseMcpIsolationSpec({ ...spec, readOnlyTools: names })!;
  assert.deepEqual(parsed.readOnlyTools, names);
  parsed.readOnlyTools!.pop();
  assert.equal(names.length, 64);
  const pattern = new RegExp(field.items.pattern, 'u');
  for (const name of ['a', 'a'.repeat(81), 'read*', 'read/query', 'read value', 'read\n']) {
    assert.equal(pattern.test(name), false);
    assert.throws(() => parseMcpIsolationSpec({ ...spec, readOnlyTools: [name] }), /invalid_mcp_isolation_manifest/u);
  }
  for (const readOnlyTools of [null, 'query', [1], ['query', 'query'], [...names, 'overflow']]) {
    assert.throws(() => parseMcpIsolationSpec({ ...spec, readOnlyTools }), /invalid_mcp_isolation_manifest/u);
  }
});
