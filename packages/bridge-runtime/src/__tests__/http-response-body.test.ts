import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readBoundedUtf8Response } from '../http-response-body.js';

test('shared HTTP reader accepts an exact multibyte budget and rejects the final excess byte', async () => {
  const bytes = Buffer.from('中文', 'utf8');
  const response = () => new Response(new ReadableStream<Uint8Array>({ start(controller) {
    for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
    controller.close();
  } }));
  assert.deepEqual(await readBoundedUtf8Response(response(), { maxBytes: bytes.length }), { text: '中文', bytes: bytes.length });
  await assert.rejects(readBoundedUtf8Response(response(), { maxBytes: bytes.length - 1 }), { code: 'response_limit' });
});

test('shared HTTP reader cancels a declared oversized body without waiting for an uncooperative cancel callback', async () => {
  let cancelled = false;
  const response = new Response(new ReadableStream({ cancel() { cancelled = true; return new Promise<void>(() => {}); } }),
    { headers: { 'content-length': '10000' } });
  await assert.rejects(readBoundedUtf8Response(response, { maxBytes: 100 }), { code: 'response_limit' });
  assert.equal(cancelled, true);
});

test('shared HTTP reader aborts an unresponsive body even when stream cancellation never settles', async () => {
  let cancelled = false;
  const response = new Response(new ReadableStream({ cancel() { cancelled = true; return new Promise<void>(() => {}); } }));
  const controller = new AbortController(), reason = new Error('controlled-test-cancellation');
  const reading = readBoundedUtf8Response(response, { maxBytes: 100, signal: controller.signal });
  const rejected = assert.rejects(reading, error => error === reason);
  controller.abort(reason);
  await rejected;
  assert.equal(cancelled, true);
});

test('shared HTTP reader verifies decoder EOF and permits only empty data after a zero remaining budget', async () => {
  await assert.rejects(readBoundedUtf8Response(new Response(Uint8Array.of(195)), { maxBytes: 100 }), { code: 'invalid_utf8' });
  assert.deepEqual(await readBoundedUtf8Response(new Response(null), { maxBytes: 0 }), { text: '', bytes: 0 });
  await assert.rejects(readBoundedUtf8Response(new Response('x'), { maxBytes: 0 }), { code: 'response_limit' });
});
