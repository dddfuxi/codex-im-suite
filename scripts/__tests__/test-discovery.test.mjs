import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { discoverTests } from '../test-discovery.mjs';

test('test discovery includes nested domain tests and ignores symlinks and production files', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-test-discovery-'));
  try {
    fs.mkdirSync(path.join(root, 'domain'));
    for (const file of ['root.test.ts', 'domain/policy.test.ts', 'domain/render.test.tsx', 'domain/policy.ts']) {
      fs.writeFileSync(path.join(root, file), '');
    }
    assert.deepEqual(discoverTests(root).map((file) => path.relative(root, file).replace(/\\/gu, '/')),
      ['domain/policy.test.ts', 'domain/render.test.tsx', 'root.test.ts']);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('package runner imports an absolute setup path and resolves tsx outside the package cwd', { timeout: 20000 }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-runner-import-'));
  try {
    fs.mkdirSync(path.join(root, 'src', 'nested'), { recursive: true });
    const setup = path.join(root, 'setup with spaces.mjs');
    fs.writeFileSync(setup, 'globalThis.runnerSetupLoaded = true;', 'utf8');
    fs.writeFileSync(path.join(root, 'src', 'nested', 'fixture.test.ts'), [
      "import { test } from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import path from 'node:path';",
      "import os from 'node:os';",
      "import fs from 'node:fs';",
      "test('actual nested test executed', () => {",
      'assert.equal(globalThis.runnerSetupLoaded, true);',
      "assert.equal(path.relative(os.tmpdir(), process.env.CTI_HOME).startsWith('..'), false);",
      "fs.writeFileSync(path.join(process.cwd(), 'executed'), 'yes');",
      '});',
    ].join('\n'), 'utf8');
    const environment = { ...process.env };
    delete environment.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('../run-package-tests.mjs', import.meta.url)), '--setup', setup], {
      cwd: root, encoding: 'utf8', timeout: 15000, env: environment,
    });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.equal(fs.readFileSync(path.join(root, 'executed'), 'utf8'), 'yes');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('package runner rejects a missing requested test before executing a partial suite', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-runner-missing-'));
  try {
    const existing = path.join(root, 'existing.test.mjs');
    fs.writeFileSync(existing, "import fs from 'node:fs'; fs.writeFileSync('executed', 'yes');", 'utf8');
    const environment = { ...process.env };
    delete environment.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, [
      fileURLToPath(new URL('../run-package-tests.mjs', import.meta.url)), existing, path.join(root, 'missing.test.ts'),
    ], { cwd: root, encoding: 'utf8', timeout: 10000, env: environment });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Package test input is missing/);
    assert.equal(fs.existsSync(path.join(root, 'executed')), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
