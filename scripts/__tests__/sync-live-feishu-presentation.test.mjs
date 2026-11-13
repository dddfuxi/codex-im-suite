import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import * as esbuild from 'esbuild';
import { applyPresentationPatch, assertPresentationBridgeStopped, preparePresentationPatch, presentationTargets, verifyPresentationPatch } from '../sync-live-feishu-presentation.mjs';

const suiteRoot = path.resolve(import.meta.dirname, '../..');
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const put = async (file, bytes) => { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, bytes); };
const markdown = `import type { OutboundMention, RunSummary, ToolCallInfo } from '../types.js';
export function buildCardContent(
  text: string,
  mentions: OutboundMention[] = [],
  cardHero?: FeishuCardHeroImage,
): string {
  const elements: Array<Record<string, unknown>> = [];
  if (cardHero) elements.push(buildFeishuCardHeroElement(cardHero));
  elements.push({ tag: 'markdown', content: renderFeishuMarkdownMentions(text, mentions) });
  return JSON.stringify({ schema: '2.0', body: { elements } });
}
export function buildFinalCardJson(
  text: string,
  tools: ToolCallInfo[],
  footer: { status: string; elapsed: string } | null,
  summary?: RunSummary,
  mentions: OutboundMention[] = [],
  agentProgress?: AgentCardProgressSnapshot,
  cardHero?: FeishuCardHeroImage,
): string {
  const elements = [];
  let content = stripStandaloneCompletionMarkLines(preprocessFeishuMarkdown(extractStreamingFinalResponse(text)));
  if (!content.trim()) {
    content = '未完成：模型没有返回可展示结果。';
  }
  const effectiveStatus = inferVisibleFinalCardStatus(footer?.status || '', content);
  const splitContent = splitFinalCardContentForDisplay(content);
  const titledContent = extractFinalCardTitleAndBody(splitContent.result || content);
  const omitHeader = shouldOmitFinalCardHeader(effectiveStatus, titledContent.title, tools, footer, summary, agentProgress);
  elements.push({
    tag: 'markdown',
    content: buildFinalEvidenceSummary(effectiveStatus, tools),
    text_align: 'left',
    text_size: 'notation',
  });
  return JSON.stringify({ body: { elements }, omitHeader, cardHero, titledContent });
}
`;
const adapter = `import {
  htmlToFeishuMarkdown,
  buildCardContent,
} from '../markdown/feishu.js';
export class FeishuAdapter {
  async send(message) { if (message.parseMode === 'Markdown' || message.feishuCardHero) return this.sendAsCard(message.address.chatId, message.text); }
  private async sendAsCard(
    chatId: string,
    text: string,
    replyToMessageId?: string,
    mentions: OutboundMention[] = [],
    cardHero?: FeishuCardHeroImage,
  ): Promise<SendResult> {
    const cardContent = buildCardContent(text, mentions, cardHero);
    try {
      await this.restClient.im.message.create({ params: { receive_id_type: 'chat_id' }, data: { receive_id: chatId, content: cardContent } });
    } catch (error) {
      if (replyToMessageId) return this.sendAsCard(chatId, text, undefined, mentions, cardHero);
    }
    return this.sendAsPost(chatId, text, replyToMessageId, mentions);
  }
  private async sendAsPost(
    chatId: string,
    text: string,
    replyToMessageId?: string,
    mentions: OutboundMention[] = [],
  ): Promise<SendResult> {
    await this.restClient.im.message.create({ params: { receive_id_type: 'chat_id' }, data: { receive_id: chatId, text } });
    if (replyToMessageId) return this.sendAsPost(chatId, text, undefined, mentions);
    const fallbackMessage: OutboundMessage = {
      address: { channelType: 'feishu', chatId },
        text,
        mentions,
    };
    const content = this.buildFeishuTextPayload(text, fallbackMessage);
    return this.restClient.im.message.create({ params: { receive_id_type: 'chat_id' }, data: { receive_id: chatId, content } });
  }
  async sendDirectMessage(request) {
    const body = request.text, targetText = request.targetText;
    const resolved = { userId: 'ou_fixture', name: 'fixture' }, receiveIdType = 'open_id', verifiedStickerKey = '';
    const messageText = request.parseMode === 'Markdown'
      ? preprocessFeishuMarkdown(body)
      : body;
    const data = verifiedStickerKey ? { msg_type: 'sticker' } : { msg_type: 'text', text: messageText };

    try {
      const res = await this.restClient.im.message.create({
        params: { receive_id_type: receiveIdType },
        data,
      });
      return { ok: true, messageId: res.data.message_id };
    } catch (error) { return { ok: false }; }
  }
  async sendConversationMessage(request) {
    const body = request.text, targetId = request.target.id, receiveIdType = 'chat_id';
    const messageText = request.parseMode === 'Markdown'
      ? preprocessFeishuMarkdown(body)
      : body;
    const data = request.parseMode === 'Markdown' ? { content: buildCardContent(messageText) } : { text: messageText };

    try {
      const res = await this.restClient.im.message.create({
        params: { receive_id_type: receiveIdType },
        data,
      });
      if (res?.data?.message_id) {
        return {
          ok: true,
          messageId: res.data.message_id,
          targetId,
        };
      }
      return { ok: false, error: res?.msg || 'Feishu cross-conversation message send failed' };
    } catch (error) { return { ok: false }; }
  }
}
`;
const engine = `function buildBridgeScopedPrompt(binding) { return getAgentPolicyPromptLines([
  'agent_kernel.proactive_completion',
  'delivery_layer.result_envelope',
]); }
`;
const authorization = 'function extractFeishuCliUserAuthorizationPolicyViolation(input) { let userMessage;\n'
  + "if(input.a) userMessage = '未发起飞书用户授权：`--recommend` 会扩展为一组推荐权限，范围仍然过宽。请先执行目标 API 或查看 schema，只申请当前动作缺少的一个精确 scope。';\n"
  + "else if(input.b) userMessage = '未发起飞书用户授权：按 domain 授权会一次加入整组业务权限。请改为当前动作真实缺少的一个 `--scope`。';\n"
  + "else if(input.c) userMessage = '未发起飞书用户授权：没有提供当前动作需要的精确 scope。请先取得真实 missing_scope 证据。';\n"
  + 'else if(input.d) userMessage = `未发起飞书用户授权：本次同时请求了 ${input.scopes.length} 项权限。`;\n'
  + 'else userMessage = `未发起飞书用户授权：${input.scopes[0]} 是当前应用 bot 缺少的权限。`;\nreturn userMessage; }\n';
const provider = `const SYSTEM_PROMPT_CHAR_BUDGET = 4000;
function normalizeText(text) { return text.trim(); }
function truncateSystemPromptPreservingProtocols(text: string, maxLen = SYSTEM_PROMPT_CHAR_BUDGET): string {
  const normalized = normalizeText(text);
  return truncateTextPreservingBoundaries(normalized, maxLen);
}
export function buildTurnPrompt(params, identity) {
  const systemPrompt = truncateSystemPromptPreservingProtocols(params.systemPrompt || '');
  return [systemPrompt, identity && buildRuntimeModelIdentityPrompt(identity)].join('');
}
function independentImageWrapper() { return 'native images retained exactly'; }
`;

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cti-presentation-test-'));
  const f = { root, suiteRoot, liveCore: path.join(root, 'core'), liveRuntime: path.join(root, 'runtime'), ctiHome: path.join(root, 'home'), outputRoot: path.join(root, 'prepared') };
  const registrySource = await fs.readFile(path.join(suiteRoot, 'packages/bridge-core/src/lib/bridge/agent-architecture.ts'), 'utf8');
  const tree = ts.createSourceFile('registry.ts', registrySource, ts.ScriptTarget.Latest, true);
  let policy;
  const visit = node => { if (ts.isObjectLiteralExpression(node) && node.properties.some(property => ts.isPropertyAssignment(property) && property.name.getText(tree) === 'id' && property.initializer.text === 'policy_registry.feishu_permission_minimization')) policy = node.getText(tree); ts.forEachChild(node, visit); };
  visit(tree);
  const registry = `const POLICY = ${policy}; function getAgentPolicyPromptLines() { return POLICY.promptLines; }`;
  const modules = new Map([['markdown/feishu', markdown], ['adapters/feishu-adapter', adapter], ['conversation-engine', engine], ['feishu-cli-user-auth', authorization]]);
  f.before = new Map();
  for (const [name, source] of modules) {
    f.before.set(`core/src/lib/bridge/${name}.ts`, source);
    f.before.set(`core/dist/lib/bridge/${name}.js`, (await esbuild.transform(source, { loader: 'ts', format: 'esm', target: 'node20', charset: 'utf8' })).code);
  }
  f.before.set('runtime/src/codex-provider.ts', provider);
  const withoutImports = value => value.replace(/import[^;]+;/gu, '').replace(/\bexport /gu, '');
  const daemon = (await esbuild.transform([registry, ...modules.values(), provider].map(withoutImports).join('\n'), { loader: 'ts', format: 'esm', target: 'node20', charset: 'utf8' })).code;
  f.before.set('runtime/dist/daemon.mjs', daemon + "\n// unrelated bundle bytes\nconst unrelatedFeature = 'preserved';\n");
  for (const [name, bytes] of f.before) await put(path.join(root, name), bytes);
  await put(path.join(f.liveCore, 'src/lib/bridge/agent-architecture.ts'), registry);
  await put(path.join(f.liveRuntime, '.suite-release.json'), 'full-release-fingerprint');
  await put(path.join(f.liveRuntime, 'config.env'), 'configuration-sentinel');
  return f;
}

async function preparedFixture() {
  const f = await fixture();
  Object.assign(f, await preparePresentationPatch(f));
  const plan = JSON.parse(await fs.readFile(f.planFile, 'utf8'));
  const daemonHash = plan.files.find(item => `${item.area}/${item.relative}` === 'runtime/dist/daemon.mjs').afterHash;
  const providerHash = plan.files.find(item => `${item.area}/${item.relative}` === 'runtime/src/codex-provider.ts').afterHash;
  const common = {
    ok: true,
    planHash: f.planHash,
    candidateDaemonSha256: daemonHash,
    actualCandidateFunctionsExecuted: true,
    productionModuleStarted: false,
    platformApiCalled: false,
    authorizationStarted: false,
    tests: [{ name: 'candidate-functions', ok: true }],
  };
  await put(path.join(f.outputRoot, 'presentation-integration-receipt.json'), JSON.stringify({
    schema: 'codex-im-suite/feishu-presentation-integration/v1', ...common,
  }));
  await put(path.join(f.outputRoot, 'provider-integration-receipt.json'), JSON.stringify({
    schema: 'codex-im-suite/feishu-auth-provider-integration/v1', ...common, candidateProviderSha256: providerHash,
  }));
  return f;
}
async function unchanged(f) { for (const [name, bytes] of f.before) assert.equal(await fs.readFile(path.join(f.root, name), 'utf8'), bytes); }
async function rewritePlan(f, mutate) {
  const { planHash, ...plan } = JSON.parse(await fs.readFile(f.planFile, 'utf8'));
  await mutate(plan);
  await fs.writeFile(f.planFile, JSON.stringify({ ...plan, planHash: digest(JSON.stringify(plan)) }));
}

test('prepare and verify leave live unchanged; apply changes exactly the fixed targets and independent receipt', async () => {
  const f = await preparedFixture();
  try {
    await unchanged(f);
    assert.equal((await verifyPresentationPatch(f)).pending.length, 10);
    const receipt = await applyPresentationPatch(f);
    assert.equal(receipt.mode, 'feishu-presentation-only');
    assert.equal(receipt.files.length, presentationTargets.length);
    assert.equal(receipt.integrationReceipts.length, 2);
    assert.ok(receipt.integrationReceipts.every(item => /^[a-f0-9]{64}$/u.test(item.sha256)));
    for (const item of receipt.files) assert.equal(digest(await fs.readFile(path.join(f.root, item.area, item.relative))), item.afterHash);
    const daemon = await fs.readFile(path.join(f.liveRuntime, 'dist/daemon.mjs'), 'utf8');
    assert.ok(daemon.endsWith("\n// unrelated bundle bytes\nconst unrelatedFeature = 'preserved';\n"));
    assert.match(daemon, /function independentImageWrapper\(\) \{\s*return "native images retained exactly";\s*\}/u);
    assert.equal(await fs.readFile(path.join(f.liveRuntime, '.suite-release.json'), 'utf8'), 'full-release-fingerprint');
    assert.equal(await fs.readFile(path.join(f.liveRuntime, 'config.env'), 'utf8'), 'configuration-sentinel');
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(f.outputRoot, 'applied-receipt.json'), 'utf8')), receipt);
  } finally { await fs.rm(f.root, { recursive: true, force: true }); }
});

test('live and backup drift are refused before writes', async () => {
  const f = await preparedFixture();
  try {
    const target = path.join(f.liveRuntime, 'src/codex-provider.ts');
    await fs.appendFile(target, '// concurrent edit');
    await assert.rejects(applyPresentationPatch(f), /baseline changed/u);
    assert.ok((await fs.readFile(target, 'utf8')).endsWith('// concurrent edit'));
    await fs.writeFile(target, provider);
    await fs.appendFile(path.join(f.outputRoot, 'before/runtime/src/codex-provider.ts'), '// corrupt backup');
    await assert.rejects(verifyPresentationPatch(f), /baseline changed/u);
  } finally { await fs.rm(f.root, { recursive: true, force: true }); }
});

test('apply requires passing integration evidence bound to this plan and both candidates', async () => {
  const f = await preparedFixture();
  try {
    const files = ['presentation-integration-receipt.json', 'provider-integration-receipt.json'];
    for (const relative of files) {
      const file = path.join(f.outputRoot, relative), original = await fs.readFile(file);
      await fs.rm(file);
      assert.equal((await verifyPresentationPatch(f)).pending.length, presentationTargets.length);
      await assert.rejects(applyPresentationPatch(f), /Missing presentation patch file/u);
      await fs.writeFile(file, original);
      for (const change of [
        receipt => { receipt.planHash = '0'.repeat(64); },
        receipt => { receipt.candidateDaemonSha256 = '0'.repeat(64); },
        receipt => { receipt.actualCandidateFunctionsExecuted = false; },
        receipt => { receipt.productionModuleStarted = true; },
        receipt => { receipt.platformApiCalled = true; },
        receipt => { receipt.authorizationStarted = true; },
        receipt => { receipt.tests[0].ok = false; },
        receipt => { receipt.tests.push({ ...receipt.tests[0] }); },
        ...(relative.startsWith('provider') ? [receipt => { receipt.candidateProviderSha256 = '0'.repeat(64); }] : []),
      ]) {
        const receipt = JSON.parse(original);
        change(receipt);
        await fs.writeFile(file, JSON.stringify(receipt));
        await assert.rejects(applyPresentationPatch(f), /invalid candidate integration evidence/u);
        await unchanged(f);
      }
      await fs.writeFile(file, original);
    }
    await rewritePlan(f, plan => { plan.sourceHashes[Object.keys(plan.sourceHashes)[0]] = '0'.repeat(64); });
    await assert.rejects(verifyPresentationPatch(f), /Suite presentation source changed/u);
  } finally { await fs.rm(f.root, { recursive: true, force: true }); }
});

test('rehashed arbitrary candidate edits are refused by source reconstruction', async () => {
  const f = await preparedFixture();
  try {
    const candidate = path.join(f.outputRoot, 'candidate/runtime/dist/daemon.mjs');
    const bytes = (await fs.readFile(candidate, 'utf8')).replace("const unrelatedFeature = 'preserved';", "const unrelatedFeature = 'changed';");
    await fs.writeFile(candidate, bytes);
    await rewritePlan(f, plan => { plan.files.find(item => item.relative === 'dist/daemon.mjs').afterHash = digest(bytes); });
    await assert.rejects(applyPresentationPatch(f), /outside approved presentation wiring/u);
    await unchanged(f);
  } finally { await fs.rm(f.root, { recursive: true, force: true }); }
});

test('traversal, duplicate, incomplete and invalid-hash plans fail closed', async () => {
  const f = await preparedFixture();
  try {
    const original = await fs.readFile(f.planFile);
    for (const mutate of [plan => { plan.files[0].relative = '../config.env'; }, plan => { plan.files[0] = plan.files[1]; }, plan => { plan.files.pop(); }, plan => { plan.files[0].afterHash = 'invalid'; }]) {
      await fs.writeFile(f.planFile, original);
      await rewritePlan(f, mutate);
      await assert.rejects(verifyPresentationPatch(f), /Unexpected\/duplicate|Incomplete/u);
    }
    await unchanged(f);
  } finally { await fs.rm(f.root, { recursive: true, force: true }); }
});

test('unknown and duplicate renderer/provider/engine wiring are rejected at preparation', async () => {
  for (const [name, transform] of [
    ['core/src/lib/bridge/markdown/feishu.ts', bytes => bytes.replace('renderFeishuMarkdownMentions(text, mentions)', 'unknownRenderer(text)')],
    ['runtime/src/codex-provider.ts', bytes => bytes + '\nfunction buildTurnPrompt() {}'],
    ['core/src/lib/bridge/conversation-engine.ts', bytes => bytes.replace("'agent_kernel.proactive_completion',", "'agent_kernel.proactive_completion', 'policy_registry.feishu_permission_minimization',")],
  ]) {
    const f = await fixture();
    try {
      await fs.writeFile(path.join(f.root, name), transform(f.before.get(name)));
      await assert.rejects(preparePresentationPatch(f), /Unknown|unknown|Missing\/duplicate|Duplicate/u);
    } finally { await fs.rm(f.root, { recursive: true, force: true }); }
  }
});

test('bridge, supervisor, invalid PID and deployment lock all prevent apply', async () => {
  const f = await preparedFixture();
  try {
    for (const name of ['bridge.pid', 'bridge-supervisor.pid']) {
      await put(path.join(f.ctiHome, 'runtime', name), String(process.pid));
      await assert.rejects(applyPresentationPatch(f), /is running/u);
      await fs.rm(path.join(f.ctiHome, 'runtime', name));
    }
    await put(path.join(f.ctiHome, 'runtime/bridge.pid'), 'invalid');
    await assert.rejects(assertPresentationBridgeStopped(f.ctiHome), /Invalid Bridge PID/u);
    await fs.rm(path.join(f.ctiHome, 'runtime/bridge.pid'));
    await put(path.join(f.liveRuntime, '.feishu-presentation-deployment.lock'), 'other deployment');
    await assert.rejects(applyPresentationPatch(f), /holds the lock/u);
    assert.equal(await fs.readFile(path.join(f.liveRuntime, '.feishu-presentation-deployment.lock'), 'utf8'), 'other deployment');
    await unchanged(f);
  } finally { await fs.rm(f.root, { recursive: true, force: true }); }
});

test('partial write and receipt failures roll back all files and prior receipts', async () => {
  const f = await preparedFixture();
  try {
    const receipt = path.join(f.liveRuntime, 'feishu-presentation-deployment-receipt.json');
    await put(receipt, 'prior deployment receipt');
    await assert.rejects(applyPresentationPatch({ ...f, beforeWrite: (_, count) => { if (count === 3) throw new Error('injected write failure'); } }), /injected write failure/u);
    await unchanged(f);
    await assert.rejects(applyPresentationPatch({ ...f, beforeReceipt: relative => { if (relative === 'applied-receipt.json') throw new Error('injected receipt failure'); } }), /injected receipt failure/u);
    await unchanged(f);
    assert.equal(await fs.readFile(receipt, 'utf8'), 'prior deployment receipt');
    await assert.rejects(fs.stat(path.join(f.outputRoot, 'applied-receipt.json')), { code: 'ENOENT' });
  } finally { await fs.rm(f.root, { recursive: true, force: true }); }
});

test('concurrent edits during apply survive while other targets roll back', async () => {
  const f = await preparedFixture();
  try {
    const first = path.join(f.liveCore, 'src/lib/bridge/markdown/feishu.ts');
    await assert.rejects(applyPresentationPatch({ ...f, beforeWrite: async (_, count) => { if (count === 2) { await fs.writeFile(first, 'concurrent user work'); throw new Error('intervening edit'); } } }), /rollback needs attention/u);
    assert.equal(await fs.readFile(first, 'utf8'), 'concurrent user work');
    for (const [name, bytes] of f.before) if (name !== 'core/src/lib/bridge/markdown/feishu.ts') assert.equal(await fs.readFile(path.join(f.root, name), 'utf8'), bytes);
    await assert.rejects(fs.stat(path.join(f.liveRuntime, '.feishu-presentation-deployment.lock')), { code: 'ENOENT' });
  } finally { await fs.rm(f.root, { recursive: true, force: true }); }
});

test('Bridge restart between writes aborts and rolls back, and registry drift is refused', async () => {
  const f = await preparedFixture();
  try {
    await assert.rejects(applyPresentationPatch({ ...f, beforeWrite: async (_, count) => { if (count === 2) await put(path.join(f.ctiHome, 'runtime/bridge-supervisor.pid'), String(process.pid)); } }), /is running/u);
    await unchanged(f);
    await fs.rm(path.join(f.ctiHome, 'runtime/bridge-supervisor.pid'));
    await fs.appendFile(path.join(f.liveCore, 'src/lib/bridge/agent-architecture.ts'), '// concurrent registry');
    await assert.rejects(verifyPresentationPatch(f), /registry baseline changed/u);
  } finally { await fs.rm(f.root, { recursive: true, force: true }); }
});

test('registry and lock ownership changes between writes abort and preserve concurrent state', async () => {
  const f = await preparedFixture();
  try {
    const registry = path.join(f.liveCore, 'src/lib/bridge/agent-architecture.ts');
    const originalRegistry = await fs.readFile(registry);
    await assert.rejects(applyPresentationPatch({ ...f, beforeWrite: async (_, count) => {
      if (count === 2) await fs.appendFile(registry, '// intervening registry work');
    } }), /registry changed during deployment/u);
    await unchanged(f);
    assert.ok((await fs.readFile(registry, 'utf8')).endsWith('// intervening registry work'));
    await fs.writeFile(registry, originalRegistry);
    const lock = path.join(f.liveRuntime, '.feishu-presentation-deployment.lock');
    await assert.rejects(applyPresentationPatch({ ...f, beforeWrite: async (_, count) => {
      if (count === 2) await fs.writeFile(lock, 'another deployment lock');
    } }), /lock ownership changed/u);
    await unchanged(f);
    assert.equal(await fs.readFile(lock, 'utf8'), 'another deployment lock');
  } finally { await fs.rm(f.root, { recursive: true, force: true }); }
});

test('a concurrently replaced new receipt is preserved during rollback without a null-buffer error', async () => {
  const f = await preparedFixture();
  try {
    const receipt = path.join(f.liveRuntime, 'feishu-presentation-deployment-receipt.json');
    await assert.rejects(applyPresentationPatch({ ...f, beforeReceipt: async relative => {
      if (relative === 'applied-receipt.json') {
        await fs.writeFile(receipt, 'intervening receipt work');
        throw new Error('injected later receipt failure');
      }
    } }), error => {
      assert.ok(error instanceof AggregateError);
      assert.ok(error.errors.some(item => /Concurrent edit blocks presentation receipt rollback/u.test(item.message)));
      assert.ok(error.errors.every(item => !(item instanceof TypeError)));
      return true;
    });
    await unchanged(f);
    assert.equal(await fs.readFile(receipt, 'utf8'), 'intervening receipt work');
  } finally { await fs.rm(f.root, { recursive: true, force: true }); }
});

test('a symlink candidate and preparation inside live are refused', async t => {
  const f = await preparedFixture();
  try {
    await assert.rejects(preparePresentationPatch({ ...f, outputRoot: path.join(f.liveRuntime, 'nested') }), /overlaps live/u);
    const candidate = path.join(f.outputRoot, 'candidate/core');
    await fs.rename(candidate, candidate + '-real');
    try { await fs.symlink(candidate + '-real', candidate, 'junction'); }
    catch (error) { if (error.code === 'EPERM') { t.skip('Host does not permit symlinks'); return; } throw error; }
    await assert.rejects(verifyPresentationPatch(f), /Symlink/u);
  } finally { await fs.rm(f.root, { recursive: true, force: true }); }
});

test('PowerShell mode rejects combinations before any broad synchronization path', async () => {
  const source = await fs.readFile(path.join(suiteRoot, 'scripts/sync-live-skill.ps1'), 'utf8');
  const mode = source.slice(source.indexOf('if ($FeishuPresentationOnly)'), source.indexOf('if ($NativeImageArtifactsOnly)'));
  assert.match(mode, /PreparedFeishuPresentation requires FeishuPresentationOnly/u);
  for (const option of ['ControlPanelOnly', 'NativeImageArtifactsOnly', 'PreparedNativeImages']) assert.ok(mode.includes(`$${option}`));
  if (source.slice(0, source.indexOf('$ErrorActionPreference')).includes('$ScheduledTaskReadPolicyOnly')) {
    for (const option of ['ScheduledTaskReadPolicyOnly', 'PreparedReadPolicy']) assert.ok(mode.includes(`$${option}`));
  }
  assert.match(mode, /else \{ & node \$patchScript prepare \}/u);
  assert.match(mode, /return/u);
});
