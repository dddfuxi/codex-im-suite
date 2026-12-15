import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReviewedDaemonCandidate as build } from '../lib/reviewed-daemon-candidate.mjs';

const digest = text => createHash('sha256').update(text).digest('hex');
const change = (before, after, id = 'entry') => ({ id, before, after });
const sources = [
  { path: 'packages/bridge-runtime/src/main.ts', sha256: digest('runtime') },
  { path: 'packages/bridge-core/src/index.ts', sha256: digest('core') },
];
const toolchain = { esbuild: '0.25.12' };
const recipe = (baseline, ...changes) => ({
  baseline, expectedSha256: digest(baseline), changes, sources, toolchain,
});

test('reverses UTF-8 byte spans without normalizing BOM, CRLF, unicode, or literal $ replacements', () => {
  const prefix = '\uFEFF// 测试🌊\r\nimport "./host.mjs";\r\n';
  const first = 'const oldA = 1;\r\n';
  const next = 'const oldB = 2;\r\n';
  const last = 'const answer = "保留";';
  const after = 'const answer = "$& 中文🌱";';
  const input = recipe(prefix + first + next + last + '\r\n',
    change(last, after, 'update'), change(first, '', 'remove.a'), change(next, '', 'remove.b'));
  const { code, review } = build(input);
  assert.equal(code, prefix + after + '\r\n');
  assert.equal(review.before, digest(input.baseline));
  assert.equal(review.reversed, review.before);
  assert.equal(review.candidate, digest(code));
  assert.deepEqual(review.changes.map(c => c.id), ['remove.a', 'remove.b', 'update']);
  const original = Buffer.from(input.baseline);
  const output = Buffer.from(code);
  for (const row of review.changes) {
    const edit = input.changes.find(c => c.id === row.id);
    assert.equal(original.subarray(row.offset, row.offset + row.length).toString(), edit.before);
    assert.equal(output.subarray(row.candidateOffset, row.candidateOffset + row.candidateLength).toString(), edit.after);
    assert.equal(row.candidateOffset, Buffer.byteLength(prefix));
    assert.equal(row.before, digest(edit.before));
    assert.equal(row.after, digest(edit.after));
  }
  assert.deepEqual(review.relativeImports, ['./host.mjs']);
  assert.deepEqual(review.sources, sources.toReversed());
  assert.deepEqual(review.toolchain, toolchain);
  assert.ok(!JSON.stringify(review).includes('保留'));
  assert.deepEqual(build({ ...input, changes: input.changes.toReversed(), sources: sources.toReversed() }).review, review);
});

test('looks up all anchors against the original, including overlapping occurrences and identical output', () => {
  const code = 'const aa = "aaaa";\nconst bb = "b";';
  assert.throws(() => build(recipe(code, change('aaa', 'bbb'))), /ambiguous/);
  assert.throws(() => build(recipe(code, change('missing', 'bb'))), /Missing/);
  assert.throws(() => build(recipe(code, change('const aa', 'let aa'), change('aa =', 'xx =', 'second'))), /Overlapping/);
  assert.throws(() => build(recipe(code, change('const aa', 'const cc'), change('const cc', 'const dd', 'chain'))), /Missing/);
  const result = build(recipe(code, change('"aaaa"', '"b"'), change('"b"', '"c"', 'second')));
  assert.equal(result.code, 'const aa = "b";\nconst bb = "c";');
});

test('rejects stale preimages, no-op edits, empty anchors, invalid syntax and net cancellation', () => {
  const input = recipe('const x = "abc";\r\n', change('x =', 'y ='));
  for (const expectedSha256 of [digest(input.baseline.replace('\r\n', '\n')), 'bad', input.expectedSha256.toUpperCase()]) {
    assert.throws(() => build({ ...input, expectedSha256 }), /SHA-256/);
  }
  for (const changes of [[], [change('', 'b')], [change(' ', 'b')], [change('abc', 'abc')], [change('abc', '\t')],
    [change('abc', 'def'), change('x =', 'z =')], [change('abc', 'def', ' ')]]) {
    assert.throws(() => build({ ...input, changes }));
  }
  assert.throws(() => build(recipe(input.baseline, change('ab', 'a'), change('c"', 'bc"', 'second'))), /net change/);
  assert.throws(() => build(recipe(input.baseline, change(input.baseline, ''))), /nonempty/);
  assert.throws(() => build(recipe(input.baseline, change('x =', 'x = ('))), /syntax/);
  assert.throws(() => build(recipe('\uFEFFconst x = 1;', change('\uFEFFconst', 'const'))), /BOM/);
});

test('rejects malformed text without rejecting the pinned daemon’s replacement-character detector', () => {
  const code = 'const bad = /\\uFFFD|\uFFFD|\\?{3,}/;\nconst x = "safe";';
  assert.equal(build(recipe(code, change('safe', '中文'))).code, code.replace('safe', '中文'));
  for (const bad of ['\0', '\uD800', '\uDC00', '\uFFFD']) {
    assert.throws(() => build(recipe(code, change('safe', bad))));
    assert.throws(() => build(recipe('const msg = "' + bad + '";\n' + code, change('safe', 'fine'))));
  }
});

test('binds normalized source inventory and toolchain, never forwards extra caller data', () => {
  const input = recipe('const n = 1;', change('1', '2'));
  for (const path of ['../source.ts', '/tmp/source.ts', 'C:/tmp/source.ts', 'pkg\\source.ts', 'pkg//source.ts', './source.ts']) {
    assert.throws(() => build({ ...input, sources: [{ path, sha256: digest('x') }] }), /source/);
  }
  for (const inventory of [[], [{ ...sources[0], sha256: 'x' }], [sources[0], { ...sources[0], path: sources[0].path.toUpperCase() }]]) {
    assert.throws(() => build({ ...input, sources: inventory }), /source/);
  }
  assert.throws(() => build({ ...input, toolchain: { esbuild: 'latest' } }), /esbuild/);
  const { review } = build({ ...input, toolchain: { ...toolchain, extra: 'ignored' },
    sources: sources.map(entry => ({ ...entry, extra: 'ignored' })) });
  assert.deepEqual(review.toolchain, toolchain);
  assert.deepEqual(review.sources, sources.toReversed());
});

test('checks relative ESM dependencies structurally, including side-effect imports, re-exports and lazy loads', () => {
  const code = [
    'import "./setup.mjs";',
    'import { x } from "./host.mjs";',
    'export { y } from "../shared.mjs";',
    'const load = () => import("./lazy.mjs");',
    'const note = "import(\\\'./not-code\\\')";',
  ].join('\n');
  const result = build(recipe(code, change('not-code', 'still-not-code')));
  assert.deepEqual(result.review.relativeImports, ['../shared.mjs', './host.mjs', './lazy.mjs', './setup.mjs']);
  for (const specifier of result.review.relativeImports) {
    assert.throws(() => build(recipe(code, change(specifier, './new.mjs'))), /imports changed/);
  }
  assert.throws(() => build(recipe(code, change('import "./setup.mjs";', ''))), /imports changed/);
  assert.throws(() => build(recipe(code, change('const note', 'import "./setup.mjs";\nconst note'))), /imports changed/);
  assert.throws(() => build(recipe(code, change('"./lazy.mjs"', 'getPath()'))), /Computed daemon import/);
});
