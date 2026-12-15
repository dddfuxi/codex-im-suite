import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { initBridgeContext } from '../../lib/bridge/context.js';
import type { BridgeStore } from '../../lib/bridge/host.js';
import { FeishuAdapter } from '../../lib/bridge/adapters/feishu-adapter.js';

function createStore(): BridgeStore {
  return {
    getSetting: (key: string) => ({
      bridge_feishu_app_id: 'cli_test',
      bridge_feishu_app_secret: 'secret_test',
      bridge_feishu_domain: 'https://open.feishu.cn',
    } as Record<string, string>)[key] || null,
  } as unknown as BridgeStore;
}

function setup(): void {
  initBridgeContext({
    store: createStore(),
    llm: { streamChat: () => new ReadableStream() },
    permissions: { resolvePendingPermission: () => false },
    lifecycle: {},
  });
}

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('Feishu document deletion adapter', () => {
  it('requests the Drive recycle-bin deletion with the tenant token', async () => {
    setup();
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.includes('/auth/v3/tenant_access_token/internal')) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: 'tenant_test' }), { status: 200 });
      }
      return new Response(JSON.stringify({ code: 0, msg: 'success' }), { status: 200 });
    }) as typeof fetch;

    const result = await new FeishuAdapter().deleteDocument('doc_token-valid');
    assert.deepEqual(result, { ok: true });
    const deletion = calls[1];
    assert.equal(deletion.url, 'https://open.feishu.cn/open-apis/drive/v1/files/doc_token-valid?type=docx');
    assert.equal(deletion.init?.method, 'DELETE');
    assert.equal((deletion.init?.headers as Record<string, string>).Authorization, 'Bearer tenant_test');
  });

  it('keeps a nonzero platform code as a failed deletion', async () => {
    setup();
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/auth/v3/tenant_access_token/internal')) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: 'tenant_test' }), { status: 200 });
      }
      return new Response(JSON.stringify({ code: 177001, msg: 'permission denied' }), { status: 200 });
    }) as typeof fetch;

    const result = await new FeishuAdapter().deleteDocument('doc-forbidden');
    assert.equal(result.ok, false);
    assert.match(result.error || '', /177001/);
    assert.doesNotMatch(result.error || '', /permission denied/);
  });

  it('rejects URLs and malformed IDs before requesting credentials', async () => {
    setup();
    let calls = 0;
    globalThis.fetch = (async () => { calls += 1; throw new Error('unexpected fetch'); }) as typeof fetch;
    for (const id of ['', 'doc/token with spaces', 'https://example.feishu.cn/docx/token', 'a'.repeat(257)]) {
      assert.equal((await new FeishuAdapter().deleteDocument(id)).ok, false);
    }
    assert.equal(calls, 0);
  });

  it('does not delete after a failed tenant grant even when a token is present', async () => {
    setup();
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response(JSON.stringify({ code: 999, tenant_access_token: 'must-not-use' }));
    }) as typeof fetch;
    assert.equal((await new FeishuAdapter().deleteDocument('doc-valid')).ok, false);
    assert.equal(calls, 1);
  });

  it('treats malformed success and transport failure as unconfirmed without replay', async () => {
    setup();
    for (const outcome of ['missing-code', 'http-error', 'network-error']) {
      let calls = 0;
      globalThis.fetch = (async () => {
        calls += 1;
        if (calls === 1) return new Response(JSON.stringify({ code: 0, tenant_access_token: 'tenant_test' }));
        if (outcome === 'network-error') throw new Error('secret-test C:\\private\\file');
        return new Response(JSON.stringify(outcome === 'missing-code' ? {} : { code: 0 }), { status: outcome === 'http-error' ? 500 : 200 });
      }) as typeof fetch;
      const result = await new FeishuAdapter().deleteDocument('doc-valid');
      assert.equal(result.ok, false);
      assert.doesNotMatch(result.error || '', /secret-test|private/);
      assert.equal(calls, 2);
    }
  });

  it('does not dispatch deletion when the parent cancels during authentication', async () => {
    setup();
    const controller = new AbortController();
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1; controller.abort();
      return new Response(JSON.stringify({ code: 0, tenant_access_token: 'tenant_test' }));
    }) as typeof fetch;
    assert.equal((await new FeishuAdapter().deleteDocument('doc-valid', controller.signal)).ok, false);
    assert.equal(calls, 1);
  });

  it('cancels an in-flight tenant grant through the same parent signal', async () => {
    setup();
    const controller = new AbortController();
    let calls = 0;
    globalThis.fetch = ((_: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      calls += 1;
      assert.ok(init?.signal);
      init.signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
      controller.abort();
    })) as typeof fetch;
    const result = await new FeishuAdapter().deleteDocument('doc-valid', controller.signal);
    assert.equal(result.ok, false);
    assert.match(result.error || '', /未发起/);
    assert.equal(calls, 1);
  });
});
