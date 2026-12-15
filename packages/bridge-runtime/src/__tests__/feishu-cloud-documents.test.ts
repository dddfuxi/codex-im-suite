import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  createFeishuCloudDocumentHost,
  parseFeishuCloudLinks,
  type FeishuCloudAccessTokenProvider,
  type FeishuCloudTenantTokenProvider,
} from '../feishu-cloud-documents.js';

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('Feishu cloud document links', () => {
  const sampleConfig = { maxChars: 8000, maxRows: 2, maxRecords: 2, maxSheets: 1 };
  const privateRequest = {
    channelType: 'feishu', chatType: 'p2p', chatId: 'chat1', userId: 'sender1', messageId: 'original1',
    sessionId: 'session1', bindingId: 'binding1', requesterRole: 'viewer', workingDirectory: 'C:/fixture',
    text: '整理 https://x.feishu.cn/docx/one https://x.feishu.cn/sheets/two https://x.feishu.cn/docx/three',
  };

  it('preserves sources 1 and 3 and asks once for only the unread middle source, then rechecks permissions on resume', async () => {
    let authorized = false;
    let challenges = 0;
    const reads: string[] = [];
    const host = createFeishuCloudDocumentHost({
      config: sampleConfig, tenantTokenProvider: { getTenantAccessToken: async () => 'tenant' },
      tokenProvider: {
        getAccessToken: async (user, scopes) => {
          assert.equal(user, 'sender1');
          assert.deepEqual(scopes, ['offline_access', 'sheets:spreadsheet:readonly']);
          return authorized ? 'sender' : null;
        },
        requestUserAuthorization: async request => {
          challenges++;
          assert.deepEqual(request.linkUrls, ['https://x.feishu.cn/sheets/two']);
          assert.deepEqual(request.requestedScopes, ['offline_access', 'sheets:spreadsheet:readonly']);
          assert.equal(request.sessionId, 'session1');
          assert.equal(request.bindingId, 'binding1');
          assert.equal(request.requesterRole, 'viewer');
          assert.equal(request.text, privateRequest.text);
          return { status: 'auth_required', authorizationRequestId: 'secret-state', userMessage: '本人授权', feishuCardJson: 'private-card' };
        },
      },
      fetch: async (url, init) => {
        const auth = (init?.headers as Record<string, string>).Authorization;
        const resource = String(url).includes('/one/') ? 'one' : String(url).includes('/three/') ? 'three' : 'two';
        reads.push(auth + ':' + resource);
        if (resource !== 'two') return jsonResponse({ code: 0, data: { content: resource + ' 内容' } });
        if (auth === 'Bearer tenant') return jsonResponse({ code: 1770032, msg: 'SECRET-API-ERROR' }, 403);
        if (String(url).includes('/sheets/query')) return jsonResponse({ code: 0, data: { sheets: [{ sheet_id: 'sheet1' }] } });
        return jsonResponse({ code: 0, data: { values: [['第二篇内容']] } });
      },
    });
    const first = await host.resolveFeishuCloudLinks(privateRequest);
    assert.equal(first.status, 'partial');
    assert.deepEqual(first.steps?.map(s => s.status === 'read' ? s.source : s.reason), ['tenant', 'user_oauth', 'tenant']);
    assert.match(first.systemPrompt!, /Source 1.*one 内容.*Source 3.*three 内容/su);
    assert.doesNotMatch(first.systemPrompt!, /Source 2|https?:|secret-state|SECRET-API-ERROR/iu);
    assert.doesNotMatch(first.authorizationRequestId!, /secret-state/);
    assert.equal(first.feishuCardJson, 'private-card');
    assert.equal(challenges, 1);
    authorized = true;
    const second = await host.resolveFeishuCloudLinks({ ...privateRequest, authorizationResume: true });
    assert.equal(second.status, 'resolved');
    assert.deepEqual(second.steps?.map(s => s.status === 'read' ? s.source : s.reason), ['tenant', 'user', 'tenant']);
    assert.match(second.systemPrompt!, /Source 1.*Source 2.*第二篇内容.*Source 3/su);
    assert.deepEqual(reads.filter(item => item.startsWith('Bearer sender')), ['Bearer sender:two', 'Bearer sender:two']);
    assert.equal(challenges, 1);
  });

  it('does not send user OAuth data or read with a user identity for a group or an unknown audience', async () => {
    let userCalls = 0;
    const host = createFeishuCloudDocumentHost({
      config: sampleConfig, tenantTokenProvider: { getTenantAccessToken: async () => 'tenant' },
      tokenProvider: {
        getAccessToken: async () => { userCalls++; return 'user'; },
        requestUserAuthorization: async () => { userCalls++; throw new Error('unexpected'); },
      },
      fetch: async url => String(url).includes('/two/')
        ? jsonResponse({ code: 1770032, msg: 'sensitive' }, 403)
        : jsonResponse({ code: 0, data: { content: '应用可读' } }),
    });
    for (const chatType of ['group', undefined]) {
      const result = await host.resolveFeishuCloudLinks({ ...privateRequest, chatType });
      assert.equal(result.status, 'partial');
      assert.match(result.progressText!, /分享给应用.*私聊/u);
      assert.equal(result.feishuCardJson, undefined);
      assert.equal(result.loginUrl, undefined);
      assert.equal(userCalls, 0);
    }
  });

  it('distinguishes missing app scope, failed transport, and invalid payload without starting user OAuth', async () => {
    let userCalls = 0;
    const host = createFeishuCloudDocumentHost({
      config: sampleConfig, tenantTokenProvider: { getTenantAccessToken: async () => 'tenant' },
      tokenProvider: {
        getAccessToken: async () => { userCalls++; return null; },
        requestUserAuthorization: async () => { userCalls++; throw new Error('unexpected'); },
      },
      fetch: async url => {
        if (String(url).includes('/one/')) return jsonResponse({ code: 99991672, msg: 'SECRET from upstream' }, 403);
        if (String(url).includes('/two/')) throw new Error('SECRET network error');
        return jsonResponse({ code: 0, data: {} });
      },
    });
    const result = await host.resolveFeishuCloudLinks(privateRequest);
    assert.equal(result.status, 'error');
    assert.deepEqual(result.steps?.map(s => s.status === 'blocked' && s.reason), ['app_scope', 'network', 'api']);
    assert.doesNotMatch(JSON.stringify(result), /SECRET/);
    assert.equal(userCalls, 0);
  });

  it('never retries an already rejected token or loops to OAuth after resume', async () => {
    let requests = 0;
    let authorizations = 0;
    const host = createFeishuCloudDocumentHost({
      config: sampleConfig, tokenProvider: {
        getAccessToken: async () => 'old',
        requestUserAuthorization: async () => { authorizations++; return { status: 'authorized', accessToken: 'old' }; },
      },
      fetch: async () => { requests++; return jsonResponse({ code: 99991677 }); },
    });
    for (const authorizationResume of [false, true]) {
      const result = await host.resolveFeishuCloudLinks({ ...privateRequest, text: 'https://x.feishu.cn/docx/one', authorizationResume });
      assert.equal(result.status, 'permission_denied');
      assert.match(result.userMessage!, /已过期/);
    }
    assert.equal(requests, 2);
    assert.equal(authorizations, 1);
  });

  it('aborts a cloud read without dispatching later reads or requesting credentials', async () => {
    const abort = new AbortController();
    let reads = 0;
    let lookups = 0;
    const host = createFeishuCloudDocumentHost({
      config: sampleConfig, tenantTokenProvider: { getTenantAccessToken: async () => 'tenant' },
      tokenProvider: {
        getAccessToken: async () => { lookups++; return null; },
        requestUserAuthorization: async () => { lookups++; throw new Error('unexpected'); },
      },
      fetch: async (_url, init) => {
        reads++;
        abort.abort();
        assert.equal(init?.signal?.aborted, true);
        throw new Error('cancelled');
      },
    });
    await assert.rejects(host.resolveFeishuCloudLinks({ ...privateRequest, signal: abort.signal }), { name: 'AbortError' });
    assert.equal(reads, 1);
    assert.equal(lookups, 0);
  });

  it('restricts drafts to a fresh tool-free turn and discards incomplete or tool-bearing output', async () => {
    const host = createFeishuCloudDocumentHost({
      config: sampleConfig, tokenProvider: {
        getAccessToken: async () => null,
        requestUserAuthorization: async () => { throw new Error('unexpected'); },
      },
    });
    const draft = (events: string[]) => host.draftPartial!({ streamChat: params => {
      assert.equal(params.interactionMode, 'response_only');
      assert.equal(params.cloudDocumentEvidence, true);
      assert.equal(params.forceFreshThread, true);
      assert.equal(params.workingDirectory, undefined);
      assert.equal(params.workspacePlan, undefined);
      return new ReadableStream({ start(controller) {
        for (const type of events) controller.enqueue('data: ' + JSON.stringify({ type, data: type === 'text' ? '草稿' : '{}' }) + '\n\n');
        controller.close();
      } });
    } }, { sessionId: 'fixture', prompt: '请求', systemPrompt: '来源', signal: new AbortController().signal });
    assert.equal(await draft(['text', 'result']), '草稿');
    await assert.rejects(draft(['text']));
    await assert.rejects(draft(['text', 'tool_use', 'result']));
  });
  it('parses docx, sheets, and base links from Feishu cloud URLs', () => {
    assert.deepEqual(parseFeishuCloudLinks('https://x.feishu.cn/docx/foo，https://x.feishu.cn/docx/bar。请先总结。')
      .map(link => link.token), ['foo', 'bar']);
    const links = parseFeishuCloudLinks([
      '总结 https://example.feishu.cn/docx/doccnA1B2C3',
      '表格 https://example.feishu.cn/sheets/shtcnD4E5F6?sheet=abc',
      '多维表格 https://example.feishu.cn/base/bascnG7H8I9?table=tbl123&view=vew123',
    ].join('\n'));

    assert.deepEqual(links.map((link) => link.type), ['docx', 'sheets', 'base']);
    assert.equal(links[0].token, 'doccnA1B2C3');
    assert.equal(links[1].token, 'shtcnD4E5F6');
    assert.equal(links[2].token, 'bascnG7H8I9');
    assert.equal(links[2].tableId, 'tbl123');
    assert.equal(links[2].viewId, 'vew123');
  });

  it('parses Feishu markdown cloud document links from inbound messages', () => {
    const links = parseFeishuCloudLinks(
      '请帮我读取 [月度工作表 - 示例](https://example.feishu.cn/sheets/ExampleSheetTokenForParser123?sheet=123456) 的内容',
    );

    assert.equal(links.length, 1);
    assert.equal(links[0].type, 'sheets');
    assert.equal(links[0].token, 'ExampleSheetTokenForParser123');
    assert.equal(links[0].sheetId, '123456');
  });

  it('reads docx raw content with the Feishu user access token', async () => {
    const tokenProvider: FeishuCloudAccessTokenProvider = {
      getAccessToken: async () => 'user-token',
      requestUserAuthorization: async () => ({ status: 'auth_required', userMessage: 'not used' }),
    };
    const host = createFeishuCloudDocumentHost({
      config: {
        appId: 'cli_xxx',
        appSecret: 'secret',
        maxChars: 80000,
        maxRows: 500,
        maxRecords: 500,
        maxSheets: 5,
      },
      tokenProvider,
      fetch: async (url, init) => {
        assert.match(String(url), /\/open-apis\/docx\/v1\/documents\/doccnA1B2C3\/raw_content/);
        assert.equal((init?.headers as Record<string, string>).Authorization, 'Bearer user-token');
        return jsonResponse({ code: 0, data: { content: '真实飞书文档正文' } });
      },
    });

    const result = await host.resolveFeishuCloudLinks({
      text: '总结 https://example.feishu.cn/docx/doccnA1B2C3',
      channelType: 'feishu',
      chatId: 'oc_1',
      chatType: 'p2p',
      userId: 'ou_1',
      messageId: 'm_1',
    });

    assert.equal(result.status, 'resolved');
    assert.match(result.systemPrompt || '', /真实飞书文档正文/);
    assert.match(result.systemPrompt || '', /Feishu cloud document evidence prompt/);
    assert.match(result.systemPrompt || '', /agent context, not a final reply/);
    assert.doesNotMatch(result.systemPrompt || '', /authoritative for this turn/);
  });

  it('tries the Feishu tenant access token before requesting a user access token', async () => {
    const userTokenCalls: string[] = [];
    const tenantTokenProvider: FeishuCloudTenantTokenProvider = {
      getTenantAccessToken: async () => 'tenant-token',
    };
    const tokenProvider: FeishuCloudAccessTokenProvider = {
      getAccessToken: async (userId) => {
        userTokenCalls.push(userId);
        return 'user-token';
      },
      requestUserAuthorization: async () => {
        throw new Error('user OAuth should not be requested when tenant token can read');
      },
    };
    const host = createFeishuCloudDocumentHost({
      config: {
        appId: 'cli_xxx',
        appSecret: 'secret',
        maxChars: 80000,
        maxRows: 500,
        maxRecords: 500,
        maxSheets: 5,
      },
      tokenProvider,
      tenantTokenProvider,
      fetch: async (_url, init) => {
        assert.equal((init?.headers as Record<string, string>).Authorization, 'Bearer tenant-token');
        return jsonResponse({ code: 0, data: { content: '应用身份可读取正文' } });
      },
    });

    const result = await host.resolveFeishuCloudLinks({
      text: '总结 https://example.feishu.cn/docx/doccnA1B2C3',
      channelType: 'feishu',
      chatId: 'oc_1',
      chatType: 'p2p',
      userId: 'ou_1',
      messageId: 'm_1',
    });

    assert.equal(result.status, 'resolved');
    assert.deepEqual(userTokenCalls, []);
    assert.match(result.systemPrompt || '', /应用身份可读取正文/);
    assert.match(result.systemPrompt || '', /Feishu application tenant token/);
  });

  it('falls back to the requesting Feishu user token when the tenant token cannot access the document', async () => {
    const authorizations: string[] = [];
    const host = createFeishuCloudDocumentHost({
      config: {
        appId: 'cli_xxx',
        appSecret: 'secret',
        maxChars: 80000,
        maxRows: 500,
        maxRecords: 500,
        maxSheets: 5,
      },
      tokenProvider: {
        getAccessToken: async () => 'user-token',
        requestUserAuthorization: async () => {
          throw new Error('stored user token should be used before requesting OAuth');
        },
      },
      tenantTokenProvider: {
        getTenantAccessToken: async () => 'tenant-token',
      },
      fetch: async (_url, init) => {
        const authorization = (init?.headers as Record<string, string>).Authorization;
        authorizations.push(authorization);
        if (authorization === 'Bearer tenant-token') {
          return jsonResponse({ code: 1770032, msg: 'forbidden' }, 403);
        }
        return jsonResponse({ code: 0, data: { content: '刘丹身份可读取正文' } });
      },
    });

    const result = await host.resolveFeishuCloudLinks({
      text: '总结 https://example.feishu.cn/docx/doccnA1B2C3',
      channelType: 'feishu',
      chatId: 'oc_1',
      chatType: 'p2p',
      userId: 'ou_liudan',
      messageId: 'm_1',
    });

    assert.equal(result.status, 'resolved');
    assert.deepEqual(authorizations, ['Bearer tenant-token', 'Bearer user-token']);
    assert.match(result.systemPrompt || '', /刘丹身份可读取正文/);
    assert.match(result.systemPrompt || '', /requesting Feishu user OAuth token/);
  });

  it('asks for user authorization when tenant access is denied and no user token exists', async () => {
    let requestedScopes: string[] = [];
    const host = createFeishuCloudDocumentHost({
      config: {
        appId: 'cli_xxx',
        appSecret: 'secret',
        maxChars: 80000,
        maxRows: 500,
        maxRecords: 500,
        maxSheets: 5,
      },
      tokenProvider: {
        getAccessToken: async (_userId, scopes) => {
          requestedScopes = scopes || [];
          return null;
        },
        requestUserAuthorization: async (input) => {
          assert.equal(input.resourceClass, 'cloud_document');
          assert.deepEqual(input.requestedScopes, [
            'docx:document:readonly',
            'offline_access',
          ]);
          return {
            status: 'auth_required',
            loginUrl: 'https://accounts.feishu.cn/auth?state=nonce',
            userMessage: `请 ${input.userId} 登录飞书授权`,
            feishuCardJson: '{"card":"login"}',
          };
        },
      },
      tenantTokenProvider: {
        getTenantAccessToken: async () => 'tenant-token',
      },
      fetch: async () => jsonResponse({ code: 1770032, msg: 'forbidden' }, 403),
    });

    const result = await host.resolveFeishuCloudLinks({
      text: '总结 https://example.feishu.cn/docx/doccnA1B2C3',
      channelType: 'feishu',
      chatId: 'oc_1',
      chatType: 'p2p',
      userId: 'ou_liudan',
      messageId: 'm_1',
    });

    assert.equal(result.status, 'auth_required');
    assert.deepEqual(requestedScopes, [
      'docx:document:readonly',
      'offline_access',
    ]);
    assert.match(result.userMessage || '', /ou_liudan/);
    assert.equal(result.feishuCardJson, '{"card":"login"}');
  });

  it('explains old retries cannot start user OAuth when tenant access is denied and sender identity is missing', async () => {
    const host = createFeishuCloudDocumentHost({
      config: {
        appId: 'cli_xxx',
        appSecret: 'secret',
        maxChars: 80000,
        maxRows: 500,
        maxRecords: 500,
        maxSheets: 5,
      },
      tokenProvider: {
        getAccessToken: async () => {
          throw new Error('user token lookup requires a sender id');
        },
        requestUserAuthorization: async () => {
          throw new Error('OAuth should not be requested without a sender id');
        },
      },
      tenantTokenProvider: {
        getTenantAccessToken: async () => 'tenant-token',
      },
      fetch: async () => jsonResponse({ code: 1770032, msg: 'forbidden' }, 403),
    });

    const result = await host.resolveFeishuCloudLinks({
      text: '总结 https://example.feishu.cn/docx/doccnA1B2C3',
      channelType: 'feishu',
      chatId: 'oc_1',
      chatType: 'p2p',
      messageId: 'm_old',
    });

    assert.equal(result.status, 'auth_required');
    assert.match(result.userMessage || '', /应用 token 无法读取/);
    assert.match(result.userMessage || '', /重新发送原消息/);
  });

  it('reads sheets and formats bounded table values into prompt context', async () => {
    const calls: string[] = [];
    const host = createFeishuCloudDocumentHost({
      config: {
        appId: 'cli_xxx',
        appSecret: 'secret',
        maxChars: 80000,
        maxRows: 2,
        maxRecords: 500,
        maxSheets: 1,
      },
      tokenProvider: {
        getAccessToken: async () => 'user-token',
        requestUserAuthorization: async () => ({ status: 'auth_required', userMessage: 'not used' }),
      },
      fetch: async (url) => {
        calls.push(String(url));
        if (String(url).includes('/sheets/query')) {
          return jsonResponse({ code: 0, data: { sheets: [
            { sheet_id: 'sheet1', title: '问题收集', grid_properties: { row_count: 2, column_count: 2 } },
          ] } });
        }
        return jsonResponse({ code: 0, data: { valueRange: { values: [['问题', '建议'], ['卡顿', '优化加载']] } } });
      },
    });

    const result = await host.resolveFeishuCloudLinks({
      text: '总结 https://example.feishu.cn/sheets/shtcn123',
      channelType: 'feishu',
      chatId: 'oc_1',
      chatType: 'p2p',
      userId: 'ou_1',
      messageId: 'm_1',
    });

    assert.equal(result.status, 'resolved');
    assert.equal(calls.length, 2);
    assert.match(result.systemPrompt || '', /Do not fetch, browse, curl/);
    assert.match(result.systemPrompt || '', /requires public sharing/);
    assert.match(result.systemPrompt || '', /问题收集/);
    assert.match(result.systemPrompt || '', /卡顿/);
    assert.match(result.systemPrompt || '', /优化加载/);
  });

  it('reads bitable tables, fields, and capped records', async () => {
    const host = createFeishuCloudDocumentHost({
      config: {
        appId: 'cli_xxx',
        appSecret: 'secret',
        maxChars: 80000,
        maxRows: 500,
        maxRecords: 2,
        maxSheets: 5,
      },
      tokenProvider: {
        getAccessToken: async () => 'user-token',
        requestUserAuthorization: async () => ({ status: 'auth_required', userMessage: 'not used' }),
      },
      fetch: async (url, init) => {
        const target = String(url);
        if (target.endsWith('/tables')) {
          return jsonResponse({ code: 0, data: { items: [{ table_id: 'tbl123', name: '吐槽收集' }] } });
        }
        if (target.includes('/fields')) {
          return jsonResponse({ code: 0, data: { items: [{ field_name: '问题' }, { field_name: '建议' }] } });
        }
        assert.equal(init?.method, 'POST');
        return jsonResponse({
          code: 0,
          data: {
            has_more: false,
            items: [
              { record_id: 'rec1', fields: { 问题: '战斗节奏慢', 建议: '提高移动速度' } },
              { record_id: 'rec2', fields: { 问题: 'UI 看不清', 建议: '提高对比度' } },
            ],
          },
        });
      },
    });

    const result = await host.resolveFeishuCloudLinks({
      text: '总结 https://example.feishu.cn/base/bascn123?table=tbl123',
      channelType: 'feishu',
      chatId: 'oc_1',
      chatType: 'p2p',
      userId: 'ou_1',
      messageId: 'm_1',
    });

    assert.equal(result.status, 'resolved');
    assert.match(result.systemPrompt || '', /吐槽收集/);
    assert.match(result.systemPrompt || '', /战斗节奏慢/);
    assert.match(result.systemPrompt || '', /提高对比度/);
  });

  async function readTableFixture(resource: string, replies: unknown[], config = sampleConfig) {
    const calls: string[] = [];
    let oauthCalls = 0;
    const host = createFeishuCloudDocumentHost({
      config, tenantTokenProvider: { getTenantAccessToken: async () => 'tenant' },
      tokenProvider: {
        getAccessToken: async () => { oauthCalls++; return null; },
        requestUserAuthorization: async () => { oauthCalls++; throw new Error('unexpected'); },
      },
      fetch: async url => {
        calls.push(decodeURIComponent(String(url)));
        return jsonResponse({ code: 0, data: replies[calls.length - 1] });
      },
    });
    const result = await host.resolveFeishuCloudLinks({ ...privateRequest, text: 'https://x.feishu.cn/' + resource });
    assert.equal(oauthCalls, 0);
    assert.equal(calls.length, replies.length);
    return { result, calls };
  }

  it('keeps Sheets excerpts out of final execution without expanding the configured A1:Z window', async () => {
    const sheet = { sheet_id: 's' };
    const extra = { sheet_id: 'other' };
    for (const [sheets, values] of [
      [[sheet, extra], [['read']]],
      [[{ ...sheet, grid_properties: { row_count: 3 } }], [['read']]],
      [[{ ...sheet, grid_properties: { column_count: 27 } }], [['read']]],
      [[sheet], [['read'], ['edge']]],
      [[sheet], [['read', ...Array(25).fill(null), 'OUTSIDE_COLUMN'], [], ['OUTSIDE_ROW']]],
    ]) {
      const { result, calls } = await readTableFixture('sheets/all', [{ sheets }, { valueRange: { values } }]);
      assert.equal(result.status, 'partial');
      assert.deepEqual(result.steps, [{ index: 1, resource: 'sheets', status: 'read', source: 'tenant', truncated: true }]);
      assert.match(result.progressText!, /仅有节选/u);
      assert.match(result.systemPrompt!, /truncated.*read/su);
      assert.doesNotMatch(result.systemPrompt!, /OUTSIDE_/u);
      assert.match(calls[1], /\/values\/s!A1:Z2\?/);
    }
    const { result, calls } = await readTableFixture('sheets/all?sheet=s', [
      { sheets: [extra, sheet] },
      { values: [[0, false, ...Array(24).fill(null)], [null, ' ']] },
    ]);
    assert.equal(result.status, 'resolved');
    assert.match(calls[1], /\/values\/s!/);
  });

  it('respects record cursors and the remaining budget, distinguishing an exact final page from more data', async () => {
    const record = (n: number) => ({ fields: { n } });
    for (const more of [false, true]) {
      const { result, calls } = await readTableFixture('base/all?table=t', [
        { items: [{ table_id: 't' }], has_more: true, total: 4 },
        { items: [{ field_name: 'n' }] },
        { items: [record(1)], has_more: true, page_token: 'cursor' },
        { items: [record(2)], has_more: more, page_token: more ? 'later' : undefined },
      ]);
      assert.match(calls[2], /page_size=2$/);
      assert.match(calls[3], /page_size=1&page_token=cursor$/);
      assert.equal(result.status, more ? 'partial' : 'resolved');
      assert.match(result.systemPrompt!, /"n":1.*"n":2/su);
      assert.doesNotMatch(result.systemPrompt!, /cursor|later/u);
    }
  });

  it('preserves the first three tables and flags incomplete table, field or record pages', async () => {
    const tables = { items: [{ table_id: 't' }] };
    const fields = { items: [{ field_name: 'n' }] };
    const records = { items: [{ fields: { n: 1 } }], has_more: false };
    for (const pages of [
      [{ ...tables, has_more: true }, fields, records],
      [tables, { ...fields, has_more: true }, records],
      [tables, fields, { ...records, total: 2 }],
      [{ items: [1, 2, 3, 4].map(n => ({ table_id: 't' + n })) }, fields, records, fields, records, fields, records],
    ]) {
      const { result, calls } = await readTableFixture('base/all', pages);
      assert.equal(result.status, 'partial');
      assert.match(result.systemPrompt!, /"n":1/);
      assert.ok(calls.every(url => !url.includes('/t4/')));
    }
    const repeat = { ...records, has_more: true, page_token: 'cursor' };
    const cycle = await readTableFixture('base/all', [tables, fields, repeat, repeat], { ...sampleConfig, maxRecords: 10 });
    assert.equal(cycle.result.status, 'error');
  });

  it('does not treat empty rows, blank records or an unknown worksheet as document evidence', async () => {
    const sheets = [{ sheet_id: 's' }];
    const tables = { items: [{ table_id: 't' }] };
    const fields = { items: [{ field_name: 'n' }] };
    for (const { result } of [
      await readTableFixture('sheets/all', [{ sheets }, { values: [] }]),
      await readTableFixture('sheets/all', [{ sheets }, { values: [[null, '  ']] }]),
      await readTableFixture('sheets/all?sheet=missing', [{ sheets }]),
      await readTableFixture('base/all', [tables, fields, { items: [], has_more: false }]),
      await readTableFixture('base/all', [tables, fields, { items: [{ fields: {} }], has_more: false }]),
    ]) {
      assert.equal(result.status, 'error');
      assert.equal(result.systemPrompt, undefined);
      assert.deepEqual(result.steps?.map(step => step.status === 'blocked' && step.reason), ['api']);
    }
  });

  it('maps Feishu permission errors to a user-visible permission blocker', async () => {
    const host = createFeishuCloudDocumentHost({
      config: {
        appId: 'cli_xxx',
        appSecret: 'secret',
        maxChars: 80000,
        maxRows: 500,
        maxRecords: 500,
        maxSheets: 5,
      },
      tokenProvider: {
        getAccessToken: async () => 'user-token',
        requestUserAuthorization: async () => ({ status: 'auth_required', userMessage: 'not used' }),
      },
      fetch: async () => jsonResponse({ code: 1770032, msg: 'forbidden' }, 403),
    });

    const result = await host.resolveFeishuCloudLinks({
      text: '总结 https://example.feishu.cn/docx/doccnA1B2C3',
      channelType: 'feishu',
      chatId: 'oc_1',
      chatType: 'p2p',
      userId: 'ou_1',
      messageId: 'm_1',
    });

    assert.equal(result.status, 'permission_denied');
    assert.match(result.userMessage || '', /当前登录飞书用户或应用权限无法读取/);
  });

  it('includes endpoint-specific scopes in cloud document permission blockers', async () => {
    const host = createFeishuCloudDocumentHost({
      config: {
        appId: 'cli_xxx',
        appSecret: 'secret',
        maxChars: 80000,
        maxRows: 500,
        maxRecords: 500,
        maxSheets: 5,
      },
      tokenProvider: {
        getAccessToken: async () => 'user-token',
        requestUserAuthorization: async () => ({ status: 'auth_required', userMessage: 'not used' }),
      },
      fetch: async (url) => {
        if (String(url).includes('/tables')) {
          return jsonResponse({ code: 125403, msg: 'missing scope or permission' }, 403);
        }
        return jsonResponse({ code: 0, data: { items: [] } });
      },
    });

    const result = await host.resolveFeishuCloudLinks({
      text: '总结 https://example.feishu.cn/base/bascn123',
      channelType: 'feishu',
      chatId: 'oc_1',
      chatType: 'p2p',
      userId: 'ou_1',
      messageId: 'm_1',
    });

    assert.equal(result.status, 'permission_denied');
    assert.match(result.userMessage || '', /bitable:app:readonly/);
    assert.match(result.userMessage || '', /base:table:read/);
  });

  it('asks the Feishu user to re-authorize when an existing user token is missing newly granted Sheets scopes', async () => {
    let authorizationRequested = false;
    const host = createFeishuCloudDocumentHost({
      config: {
        appId: 'cli_xxx',
        appSecret: 'secret',
        maxChars: 80000,
        maxRows: 500,
        maxRecords: 500,
        maxSheets: 5,
      },
      tokenProvider: {
        getAccessToken: async () => 'old-user-token',
        requestUserAuthorization: async (input) => {
          authorizationRequested = true;
          assert.equal(input.text, 'summarize https://example.feishu.cn/sheets/shtcn123');
          return {
            status: 'auth_required',
            loginUrl: 'https://accounts.feishu.cn/open-apis/authen/v1/authorize?state=nonce',
            userMessage: '需要重新授权以刷新 Sheets 用户权限。',
            feishuCardJson: '{"config":{"wide_screen_mode":true}}',
          };
        },
      },
      fetch: async () => jsonResponse({
        code: 125403,
        msg: 'Access denied. One of the following scopes is required: [sheets:spreadsheet, drive:drive, sheets:spreadsheet:readonly, drive:drive:readonly, sheets:spreadsheet:read]. token_type=user',
      }, 403),
    });

    const result = await host.resolveFeishuCloudLinks({
      text: 'summarize https://example.feishu.cn/sheets/shtcn123',
      channelType: 'feishu',
      chatId: 'oc_1',
      chatType: 'p2p',
      userId: 'ou_1',
      messageId: 'm_1',
    });

    assert.equal(result.status, 'auth_required');
    assert.equal(authorizationRequested, true);
    assert.match(result.userMessage || '', /重新授权/);
    assert.equal(result.feishuCardJson, '{"config":{"wide_screen_mode":true}}');
  });

  it('does not start another OAuth request after an authorized resume is still permission denied', async () => {
    let authorizationRequests = 0;
    const host = createFeishuCloudDocumentHost({
      config: {
        appId: 'cli_xxx',
        appSecret: 'secret',
        maxChars: 80000,
        maxRows: 500,
        maxRecords: 500,
        maxSheets: 5,
      },
      tokenProvider: {
        getAccessToken: async () => 'authorized-user-token',
        requestUserAuthorization: async () => {
          authorizationRequests += 1;
          return {
            status: 'auth_required',
            userMessage: '不应再次创建授权请求。',
          };
        },
      },
      fetch: async () => jsonResponse({
        code: 125403,
        msg: 'Access denied. One of the following scopes is required: [sheets:spreadsheet:readonly]. The resource is still not shared to the user.',
      }, 403),
    });

    const result = await host.resolveFeishuCloudLinks({
      text: 'summarize https://example.feishu.cn/sheets/shtcn123',
      channelType: 'feishu',
      chatId: 'oc_1',
      chatType: 'p2p',
      userId: 'ou_1',
      messageId: 'm_1:oauth-callback',
      authorizationResume: true,
    } as any);

    assert.equal(result.status, 'permission_denied');
    assert.equal(authorizationRequests, 0);
    assert.match(result.userMessage || '', /分享|权限|scope/i);
  });
});
