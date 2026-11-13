import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CodexNativeImageArtifacts, appendNativeImagesToFinal, wrapCodexNativeImageStream } from '../codex-native-image-artifacts.js';
import { sseEvent } from '../sse-utils.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aJ4sAAAAASUVORK5CYII=', 'base64');
const THREAD = '01a1d398-0934-7000-8000-123456789abc';
const START = Date.parse('2026-11-13T06:28:00.000Z');
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-native-image-'));
  const home = path.join(root, 'home');
  const images = path.join(home, 'generated_images', THREAD);
  const sessions = path.join(home, 'sessions', '2026', '11', '13');
  const output = path.join(root, 'turn-artifacts');
  fs.mkdirSync(images, { recursive: true });
  fs.mkdirSync(sessions, { recursive: true });
  const source = path.join(images, 'ig_test.png');
  fs.writeFileSync(source, PNG);
  const rollout = path.join(sessions, `rollout-2026-11-13T14-28-00-${THREAD}.jsonl`);
  const event = (type: string, extra: Record<string, unknown> = {}, offset = 10) => ({
    timestamp: new Date(START + offset).toISOString(), type: 'event_msg', payload: { type, ...extra },
  });
  const rows = [
    { type: 'session_meta', payload: { id: THREAD } },
    event('task_started', { turn_id: 'turn-current' }),
    event('image_generation_end', { call_id: 'ig_test', status: 'completed', saved_path: source }, 20),
    event('task_complete', { turn_id: 'turn-current' }, 30),
  ];
  const write = (value: unknown[]) => fs.writeFileSync(rollout, value.map((row) => JSON.stringify(row)).join('\n') + '\n');
  const recovery = () => {
    const value = new CodexNativeImageArtifacts({ codexHome: home, artifactDirectory: output, attemptStartedAt: START });
    value.bindThread(THREAD);
    return value;
  };
  write(rows);
  return { root, home, source, rollout, output, rows, event, write, recovery, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

describe('Codex native image artifacts', () => {
  it('recovers the exact completed thread turn into managed turn storage', async () => {
    const f = fixture();
    try {
      const recovered = await f.recovery().recover(START + 100, 0);
      assert.equal(recovered.length, 1);
      assert.equal(recovered[0].callId, 'ig_test');
      assert.equal(path.dirname(recovered[0].filePath), f.output);
      assert.deepEqual(fs.readFileSync(recovered[0].filePath), PNG);
    } finally { f.cleanup(); }
  });

  it('does not recover old turns, mismatched metadata, failed images or mismatched completion', async () => {
    for (const mutation of [
      (f: ReturnType<typeof fixture>) => { (f.rows[1] as any).timestamp = new Date(START - 1).toISOString(); },
      (f: ReturnType<typeof fixture>) => { (f.rows[0] as any).payload.id = 'another-thread'; },
      (f: ReturnType<typeof fixture>) => { (f.rows[2] as any).payload.status = 'failed'; },
      (f: ReturnType<typeof fixture>) => { (f.rows[3] as any).payload.turn_id = 'another-turn'; },
      (f: ReturnType<typeof fixture>) => { f.rows.splice(3, 1); },
    ]) {
      const f = fixture();
      try { mutation(f); f.write(f.rows); assert.deepEqual(await f.recovery().recover(START + 100, 0), []); }
      finally { f.cleanup(); }
    }
  });

  it('rejects concurrent turns, future images and call ID/path mismatches', async () => {
    for (const mutation of [
      (f: ReturnType<typeof fixture>) => { f.rows.splice(2, 0, f.event('task_started', { turn_id: 'concurrent' }, 15)); },
      (f: ReturnType<typeof fixture>) => { (f.rows[2] as any).timestamp = new Date(START + 200).toISOString(); },
      (f: ReturnType<typeof fixture>) => { (f.rows[2] as any).payload.call_id = 'ig_other'; },
      (f: ReturnType<typeof fixture>) => { (f.rows[2] as any).payload.saved_path = path.join(f.root, 'outside.png'); fs.writeFileSync(path.join(f.root, 'outside.png'), PNG); },
      (f: ReturnType<typeof fixture>) => { fs.writeFileSync(f.source, 'not an image'); },
      (f: ReturnType<typeof fixture>) => { f.rows.splice(2, 0, f.event('turn_aborted', { turn_id: 'turn-current' }, 15)); },
    ]) {
      const f = fixture();
      try { mutation(f); f.write(f.rows); assert.deepEqual(await f.recovery().recover(START + 100, 0), []); }
      finally { f.cleanup(); }
    }
  });

  it('waits for a delayed exact completion without rereading unrelated sessions', async () => {
    const f = fixture();
    try {
      const complete = f.rows.pop();
      f.write(f.rows);
      const timer = setTimeout(() => fs.appendFileSync(f.rollout, `${JSON.stringify(complete)}\n`), 30);
      const result = await f.recovery().recover(START + 100, 400);
      clearTimeout(timer);
      assert.equal(result.length, 1);
    } finally { f.cleanup(); }
  });

  it('accepts future SDK image items only with a real thread, completed status and valid bytes', () => {
    const f = fixture();
    try {
      const recovery = f.recovery();
      assert.equal(recovery.acceptItem({ type: 'imageGeneration', id: 'bad', status: 'completed', result: 'bad' }), null);
      assert.equal(recovery.acceptItem({ type: 'imageGeneration', id: 'pending', status: 'generating', result: PNG.toString('base64') }), null);
      const item = recovery.acceptItem({ type: 'imageGeneration', id: 'ig_future', status: 'completed', result: PNG.toString('base64') });
      assert.ok(item);
      assert.deepEqual(fs.readFileSync(item.filePath), PNG);
      assert.equal(recovery.acceptItem({ type: 'imageGeneration', id: 'ig_future', status: 'completed', result: PNG.toString('base64') }), null);
      const unbound = new CodexNativeImageArtifacts({ codexHome: f.home, artifactDirectory: f.output, attemptStartedAt: START });
      assert.equal(unbound.acceptItem({ type: 'image_generation_call', id: 'unbound', status: 'completed', result: PNG.toString('base64') }), null);
    } finally { f.cleanup(); }
  });

  it('keeps the last envelope body and merges real images even when the model array is empty', () => {
    const final = appendNativeImagesToFinal('progress\n```cti-final\n{"kind":"text","text":"最后正文","images":[],"files":[],"reply_mode":"markdown","mentions":[]}\n```', ['/turn/image.png']);
    const payload = JSON.parse(final.match(/```cti-final\n([\s\S]*?)\n```/u)![1]);
    assert.equal(payload.text, '最后正文');
    assert.equal(payload.kind, 'image');
    assert.deepEqual(payload.images, ['/turn/image.png']);
    assert.equal(payload.reply_mode, 'markdown');
    assert.deepEqual(payload.mentions, []);

    const bare = appendNativeImagesToFinal(
      '前置说明 {"kind":"image","text":"","images":[],"files":[],"reply_mode":"plain","mentions":[{"id":"ou_1"}],"choices":[{"label":"保留"}]}',
      ['/turn/bare.png'],
    );
    const barePayload = JSON.parse(bare.match(/```cti-final\n([\s\S]*?)\n```/u)![1]);
    assert.equal(barePayload.text, '');
    assert.deepEqual(barePayload.mentions, [{ id: 'ou_1' }]);
    assert.deepEqual(barePayload.choices, [{ label: '保留' }]);
  });

  it('wraps an existing SSE stream and emits real image evidence before its original result', async () => {
    const f = fixture();
    try {
      const original = [
        sseEvent('status', { session_id: THREAD }),
        sseEvent('text', '```cti-final\n{"kind":"text","text":"图片已生成。","images":[],"files":[]}\n```'),
        sseEvent('result', { session_id: THREAD, usage: { input_tokens: 123 } }),
      ].join('');
      const source = new ReadableStream<string>({
        start(controller) {
          // Exercise chunk boundaries in the middle of JSON and SSE delimiters.
          for (let offset = 0; offset < original.length; offset += 13) controller.enqueue(original.slice(offset, offset + 13));
          controller.close();
        },
      });
      const wrapped = wrapCodexNativeImageStream(source, { artifactDirectory: f.output }, {
        codexHome: f.home, attemptStartedAt: START,
      });
      let output = '';
      for await (const chunk of wrapped as any) output += chunk;
      const events = output.trim().split('\n').map((line) => JSON.parse(line.slice(6)));
      assert.deepEqual(events.map((event) => event.type), ['status', 'text', 'tool_use', 'tool_result', 'text', 'result']);
      const toolResult = JSON.parse(events[3].data);
      const artifactResult = JSON.parse(toolResult.content);
      assert.deepEqual(fs.readFileSync(artifactResult.images[0]), PNG);
      const final = JSON.parse(events[4].data.match(/```cti-final\n([\s\S]*?)\n```/u)[1]);
      assert.deepEqual(final.images, artifactResult.images);
      assert.equal(final.text, '图片已生成。');
      assert.equal(JSON.parse(events[5].data).usage.input_tokens, 123);
    } finally { f.cleanup(); }
  });

  it('keeps classifier and response-only streams unmodified', () => {
    const source = new ReadableStream<string>({ start(controller) { controller.close(); } });
    for (const interactionMode of ['classifier', 'response_only']) {
      assert.equal(wrapCodexNativeImageStream(source, { interactionMode, artifactDirectory: '/artifacts' }, { codexHome: '/unused' }), source);
    }
  });

  it('does not recover images after an error, cancellation or missing terminal result', async () => {
    for (const mode of ['error', 'abort', 'incomplete']) {
      const f = fixture();
      try {
        const abortController = new AbortController();
        if (mode === 'abort') abortController.abort();
        const chunks = [sseEvent('status', { session_id: THREAD }), sseEvent('text', '没有图片附件。')];
        if (mode === 'error') chunks.push(sseEvent('error', 'Turn failed'));
        if (mode !== 'incomplete') chunks.push(sseEvent('result', { session_id: THREAD }));
        const source = new ReadableStream<string>({ start(controller) { for (const chunk of chunks) controller.enqueue(chunk); controller.close(); } });
        let output = '';
        for await (const chunk of wrapCodexNativeImageStream(source, { artifactDirectory: f.output, abortController }, { codexHome: f.home, attemptStartedAt: START }) as any) output += chunk;
        assert.equal(output, chunks.join(''));
        assert.equal(fs.existsSync(f.output), false);
      } finally { f.cleanup(); }
    }
  });

  it('does not recover when the terminal result itself is marked as an error', async () => {
    const f = fixture();
    try {
      const source = new ReadableStream<string>({ start(controller) {
        controller.enqueue(sseEvent('status', { session_id: THREAD }));
        controller.enqueue(sseEvent('result', { session_id: THREAD, is_error: true }));
        controller.close();
      } });
      let output = '';
      for await (const chunk of wrapCodexNativeImageStream(source, { artifactDirectory: f.output }, { codexHome: f.home, attemptStartedAt: START }) as any) output += chunk;
      assert.match(output, /is_error/);
      assert.equal(fs.existsSync(f.output), false, output);
    } finally { f.cleanup(); }
  });
});
