import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { parseToolRuntimeManifest, TOOL_RUNTIME_SCHEMA } from '../tool-runtimes.js';

const sample = () => ({ schema: TOOL_RUNTIME_SCHEMA, preparationTimeoutMs: 180000, workspaceMaxBytes: 512 * 1024 ** 2,
  maxToolBytes: 2 * 1024 ** 3, runtimes: [{ id: 'python', kind: 'python', sourceDirectory: 'C:/tools/python', entryPoint: 'python.exe', pathDirectories: ['.'] },
    { id: 'git', kind: 'git', sourceDirectory: 'C:/tools/git', entryPoint: 'cmd/git.exe', pathDirectories: ['cmd', 'ucrt64/bin', 'usr/bin'] }] });

test('trusted isolated runtime manifest normalizes bounded budgets and matches its shared schema', () => {
  assert.deepEqual(parseToolRuntimeManifest(sample()), sample());
  const defaults = parseToolRuntimeManifest({ schema: TOOL_RUNTIME_SCHEMA, runtimes: [] });
  assert.equal(defaults.preparationTimeoutMs, 180000); assert.equal(defaults.maxToolBytes, 2 * 1024 ** 3);
  const schema = JSON.parse(fs.readFileSync(new URL('../../schemas/tool-runtimes.schema.json', import.meta.url), 'utf8'));
  assert.equal(schema.$id, TOOL_RUNTIME_SCHEMA);
  assert.deepEqual(Object.keys(schema.properties).sort(), Object.keys(sample()).sort());
  assert.deepEqual(Object.keys(schema.$defs.runtime.properties).sort(), Object.keys(sample().runtimes[0]).sort());
});

test('runtime manifest refuses injected environment, ambiguous runtime identities and unbounded configuration', () => {
  for (const value of [null, {}, { ...sample(), environment: { PATH: 'host' } }, { ...sample(), preparationTimeoutMs: 0 },
    { ...sample(), maxToolBytes: 8 * 1024 ** 3 }, { ...sample(), workspaceMaxBytes: -1 },
    { ...sample(), runtimes: [...sample().runtimes, sample().runtimes[0]] },
    ...[{ id: '../python' }, { kind: 'shell' }, { entryPoint: '../python.exe' }, { sourceDirectory: '\\\\host\\share' },
      { pathDirectories: ['../host'] }, { pathDirectories: ['Lib'] }, { pathDirectories: ['.', '.'] }, { environment: { NODE_OPTIONS: '--require=host' } }]
      .map(patch => ({ ...sample(), runtimes: [{ ...sample().runtimes[0], ...patch }] }))]) assert.throws(() => parseToolRuntimeManifest(value));
});
