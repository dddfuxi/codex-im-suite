import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http, { type RequestListener } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { downloadIgnisAssets, resolveIgnisAssetReference } from '../ignis-asset-download.js';

async function setup(t: TestContext, handle: RequestListener) {
  const assetDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'cti-ignis-assets-'));
  const server = http.createServer(handle);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await fs.rm(assetDirectory, { recursive: true, force: true });
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const requests: string[] = [];
  const request: typeof fetch = (input, options) => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://cdn-asia.funplus-marketing.ai');
    requests.push(url.pathname);
    return fetch(`http://127.0.0.1:${address.port}${url.pathname}`, options);
  };
  return { assetDirectory, requests, request };
}

test('Ignis downloads only fixed CDN assets and ignores MIME as a file-name authority', async t => {
  const fixture = await setup(t, (_req, res) => res.writeHead(200, { 'content-type': 'image/png' }).end('glb-bytes'));
  const cdn = resolveIgnisAssetReference('asset-01.glb')!.url;
  const assets = await downloadIgnisAssets({ ...fixture, deliveryLimit: 20,
    fileIds: ['http://127.0.0.1/file.glb', 'https://cdn-asia.funplus-marketing.ai.evil.test/ultra/fake.glb',
      cdn + '?query=x', '../asset-01.glb', 'COM1.png', 'asset-01.glb\n', cdn, 'ASSET-01.glb'] }, { fetch: fixture.request });
  assert.deepEqual(fixture.requests, ['/ultra/asset-01.glb']);
  assert.equal(assets.files.length, 1);
  assert.deepEqual(assets.images, []);
  assert.deepEqual(assets.links, []);
  assert.equal(await fs.readFile(assets.files[0], 'utf8'), 'glb-bytes');
  assert.equal(path.basename(assets.files[0]), 'asset-01.glb');
});

test('Ignis ignores redirects and charges chunked over-limit bytes against later files', async t => {
  const reached: string[] = [];
  const fixture = await setup(t, (req, res) => {
    reached.push(req.url!);
    if (req.url?.endsWith('/redirect.png')) return res.writeHead(302, { location: '/followed' }).end();
    res.writeHead(200);
    res.write('12345');
    res.end('67890');
  });
  const assets = await downloadIgnisAssets({ ...fixture, deliveryLimit: 10, fileIds: ['redirect.png', 'oversized.glb', 'afterward.glb'] },
    { fetch: fixture.request, maxFileBytes: 6, maxBatchBytes: 9 });
  assert.deepEqual(reached, ['/ultra/redirect.png', '/ultra/oversized.glb']);
  assert.deepEqual(assets.localFiles, []);
  assert.equal(assets.links.length, 3);
  assert.deepEqual(await fs.readdir(fixture.assetDirectory), []);
});

test('Ignis cancels an active response, removes an incomplete local file and does not start the next request', async t => {
  let began!: () => void, disconnected!: () => void;
  const started = new Promise<void>(resolve => { began = resolve; });
  const closed = new Promise<void>(resolve => { disconnected = resolve; });
  const fixture = await setup(t, (_req, res) => { res.once('close', disconnected); res.write('123'); began(); });
  const parent = new AbortController();
  t.after(() => parent.abort());
  const run = downloadIgnisAssets({ ...fixture, deliveryLimit: 100, fileIds: ['partial.glb', 'another.glb'], signal: parent.signal },
    { fetch: fixture.request });
  await Promise.race([started, run.then(() => { throw new Error('download completed before the fixture streamed a response'); })]);
  parent.abort(new Error('fixture cancelled'));
  await assert.rejects(run, /fixture cancelled/);
  await closed;
  assert.deepEqual(fixture.requests, ['/ultra/partial.glb']);
  assert.deepEqual(await fs.readdir(fixture.assetDirectory), []);
});

test('Ignis shares one deadline for the download batch and does not fetch remaining assets after it expires', async t => {
  const fixture = await setup(t, (_req, res) => res.write('123'));
  const assets = await downloadIgnisAssets({ ...fixture, deliveryLimit: 100, fileIds: ['timeout.glb', 'another.glb'] },
    { fetch: fixture.request, deadlineMs: 500 });
  assert.deepEqual(fixture.requests, ['/ultra/timeout.glb']);
  assert.equal(assets.links.length, 2);
  assert.deepEqual(await fs.readdir(fixture.assetDirectory), []);
});

test('complete files exceeding the attachment limit remain available via the approved CDN reference', async t => {
  const fixture = await setup(t, (_req, res) => res.end('12345'));
  const assets = await downloadIgnisAssets({ ...fixture, deliveryLimit: 4, fileIds: ['large-image.png'] }, { fetch: fixture.request });
  assert.deepEqual(assets.images, []);
  assert.deepEqual(assets.files, []);
  assert.deepEqual(assets.links, [resolveIgnisAssetReference('large-image.png')!.url]);
  assert.equal(await fs.readFile(assets.localFiles[0], 'utf8'), '12345');
});
