import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import * as esbuild from 'esbuild';

const defaultSuiteRoot = path.resolve(import.meta.dirname, '..');
const schema = 'codex-im-suite/feishu-presentation-patch/v1';
const policyId = 'policy_registry.feishu_permission_minimization';
const coreModules = ['markdown/feishu', 'adapters/feishu-adapter', 'conversation-engine', 'feishu-cli-user-auth'];
export const presentationTargets = Object.freeze([
  ...coreModules.flatMap(name => [`core/src/lib/bridge/${name}.ts`, `core/dist/lib/bridge/${name}.js`]),
  'runtime/src/codex-provider.ts', 'runtime/dist/daemon.mjs',
]);
const sourceFiles = [
  'packages/bridge-core/src/lib/bridge/agent-architecture.ts',
  'packages/bridge-core/src/lib/bridge/markdown/feishu.ts',
  'packages/bridge-core/src/lib/bridge/adapters/feishu-adapter.ts',
  'packages/bridge-core/src/lib/bridge/conversation-engine.ts',
  'packages/bridge-runtime/src/codex-provider.ts',
];
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const itemKey = item => `${item?.area}/${item?.relative}`;
const readJson = async file => JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/u, ''));
const readOptional = async file => { try { return await fs.readFile(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };
const equalOptionalBytes = (left, right) => left === null ? right === null : Buffer.isBuffer(right) && left.equals(right);
const inside = (root, target) => target.startsWith(path.resolve(root) + path.sep);
const js = async source => (await esbuild.transform(source, { loader: 'ts', format: 'esm', target: 'node20', charset: 'utf8' })).code;

async function checkedPath(root, relative, optional = false) {
  root = path.resolve(root);
  const target = path.resolve(root, relative);
  if (!inside(root, target)) throw new Error('Presentation patch path escaped its root');
  for (let current = target; ; current = path.dirname(current)) {
    const stat = await fs.lstat(current).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (stat?.isSymbolicLink()) throw new Error('Symlink in presentation patch path');
    if (current === target && stat && !stat.isFile()) throw new Error('Presentation patch target is not a regular file');
    if (!stat && !optional) throw new Error('Missing presentation patch file or parent');
    if (current === path.dirname(current)) break;
  }
  return target;
}

function treeFor(source) {
  const tree = ts.createSourceFile('presentation.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  if (tree.parseDiagnostics.length) throw new Error('Unrecognized presentation source syntax');
  return tree;
}

function nodesMatching(tree, predicate) {
  const found = [];
  const visit = node => { if (predicate(node)) found.push(node); ts.forEachChild(node, visit); };
  visit(tree);
  return found;
}

function one(values, label) {
  if (values.length !== 1) throw new Error(`Missing/duplicate approved presentation wiring: ${label}`);
  return values[0];
}

function callable(tree, name, className) {
  return one(nodesMatching(tree, node => {
    if (!className) return ts.isFunctionDeclaration(node) && node.name?.text === name;
    if (!ts.isMethodDeclaration(node) || node.name?.getText(tree) !== name) return false;
    const parent = node.parent;
    return (ts.isClassDeclaration(parent) && parent.name?.text === className)
      || (ts.isClassExpression(parent) && ts.isVariableDeclaration(parent.parent) && parent.parent.name.getText(tree) === className);
  }), className ? `${className}.${name}` : name);
}

function replaceOnce(source, anchor, replacement, label = anchor.slice(0, 70)) {
  if (source.split(anchor).length !== 2) throw new Error(`Missing/duplicate approved presentation wiring: ${label}`);
  return source.replace(anchor, replacement);
}

class Edits {
  constructor(source) { this.source = source; this.tree = treeFor(source); this.edits = []; }
  add(start, end, after, label) {
    if (start > end || this.edits.some(edit => start < edit.end && end > edit.start)) throw new Error('Overlapping presentation edits');
    this.edits.push({ start, end, before: this.source.slice(start, end), after, label });
  }
  node(node, after, label) { this.add(node.getStart(this.tree), node.end, after, label); }
  finish() {
    let result = this.source;
    const ordered = [...this.edits].sort((a, b) => b.start - a.start || b.end - a.end);
    for (const edit of ordered) result = result.slice(0, edit.start) + edit.after + result.slice(edit.end);
    let restored = result;
    let offset = 0;
    const positions = [...this.edits].sort((a, b) => a.start - b.start || a.end - b.end).map(edit => {
      const position = edit.start + offset;
      offset += edit.after.length - edit.before.length;
      return { ...edit, position };
    });
    for (const edit of positions.reverse()) {
      if (restored.slice(edit.position, edit.position + edit.after.length) !== edit.after) throw new Error('Presentation reverse mapping failed');
      restored = restored.slice(0, edit.position) + edit.before + restored.slice(edit.position + edit.after.length);
    }
    if (restored !== this.source) throw new Error('Presentation patch changed bytes outside approved wiring');
    treeFor(result);
    return result;
  }
}

function policyLines(source) {
  const tree = treeFor(source);
  const policy = one(nodesMatching(tree, node => ts.isObjectLiteralExpression(node) && node.properties.some(property => (
    ts.isPropertyAssignment(property) && property.name.getText(tree) === 'id'
    && ts.isStringLiteral(property.initializer) && property.initializer.text === policyId
  ))), policyId);
  const property = one(policy.properties.filter(node => ts.isPropertyAssignment(node) && node.name.getText(tree) === 'promptLines'), 'canonical policy promptLines');
  if (!ts.isArrayLiteralExpression(property.initializer) || property.initializer.elements.length !== 5
    || property.initializer.elements.some(node => !ts.isStringLiteral(node))) throw new Error('Unrecognized canonical Feishu policy');
  return property.initializer.elements.map(node => node.text);
}

function wireEngine(source, suiteEngine) {
  const patch = new Edits(source), node = callable(patch.tree, 'buildBridgeScopedPrompt');
  const suiteTree = treeFor(suiteEngine), suiteNode = callable(suiteTree, 'buildBridgeScopedPrompt');
  const expected = "...(binding.channelType === 'feishu' ? ['policy_registry.feishu_permission_minimization'] : [])";
  if (!suiteNode.getText(suiteTree).includes(expected)) throw new Error('Suite Feishu policy wiring is missing');
  const calls = nodesMatching(node, item => ts.isCallExpression(item) && item.expression.getText(patch.tree) === 'getAgentPolicyPromptLines');
  const call = one(calls, 'bridge canonical policy call');
  if (call.arguments.length !== 1 || !ts.isArrayLiteralExpression(call.arguments[0])) throw new Error('Unrecognized bridge policy list');
  const elements = call.arguments[0].elements;
  if (elements.some(item => item.getText(patch.tree).includes(policyId))) throw new Error('Duplicate Feishu policy wiring');
  const anchor = one(elements.filter(item => ts.isStringLiteral(item) && item.text === 'agent_kernel.proactive_completion'), 'proactive policy anchor');
  patch.add(anchor.end, anchor.end, `,\n      ${expected}`, 'channel-scoped policy injection');
  return patch.finish();
}

async function wireProvider(source, suiteProvider, bundled = false) {
  const patch = new Edits(source), suiteTree = treeFor(suiteProvider);
  const suiteTruncator = callable(suiteTree, 'truncateSystemPromptPreservingProtocols');
  const branch = suiteTruncator.body.statements[0];
  if (!ts.isIfStatement(branch) || branch.expression.getText(suiteTree) !== 'trustedPolicyLines.length > 0'
    || suiteTruncator.parameters.length !== 3) throw new Error('Unrecognized suite trusted policy preservation');
  const truncator = callable(patch.tree, 'truncateSystemPromptPreservingProtocols');
  if (truncator.parameters.length !== 2 || truncator.getText(patch.tree).includes('trustedPolicyLines')) throw new Error('Unknown/duplicate live policy truncator');
  const firstParam = truncator.parameters[0].name.getText(patch.tree);
  const normalizer = truncator.body.statements[0].declarationList?.declarations[0]?.initializer;
  if (!normalizer || !ts.isCallExpression(normalizer) || normalizer.arguments[0]?.getText(patch.tree) !== firstParam) throw new Error('Unknown live prompt normalizer');
  let trustedBranch = branch.getText(suiteTree);
  if (bundled) {
    const compiledBranch = await js(`function __ctiTrustedPolicyBranch() { ${trustedBranch} }`);
    const branchTree = treeFor(compiledBranch);
    trustedBranch = callable(branchTree, '__ctiTrustedPolicyBranch').body.statements[0].getText(branchTree);
    trustedBranch = trustedBranch.replace(/\bnormalizeText\b/gu, normalizer.expression.getText(patch.tree)).replace(/\btext\b/gu, firstParam);
  } else if (firstParam !== 'text' || normalizer.expression.getText(patch.tree) !== 'normalizeText') throw new Error('Unknown live TypeScript prompt signature');
  patch.add(truncator.parameters[1].end, truncator.parameters[1].end,
    bundled ? ', trustedPolicyLines = []' : ', trustedPolicyLines: readonly string[] = []', 'trusted policy parameter');
  patch.add(truncator.body.getStart(patch.tree) + 1, truncator.body.getStart(patch.tree) + 1, `\n${trustedBranch}\n`, 'trusted policy branch');
  const turn = callable(patch.tree, 'buildTurnPrompt');
  const statement = one(turn.body.statements.filter(item => ts.isVariableStatement(item)
    && item.declarationList.declarations.some(declaration => declaration.name.getText(patch.tree) === 'systemPrompt')), 'turn systemPrompt');
  const initializer = statement.declarationList.declarations[0].initializer;
  if (!initializer || !ts.isCallExpression(initializer) || initializer.expression.getText(patch.tree) !== 'truncateSystemPromptPreservingProtocols'
    || initializer.arguments.length !== 1) throw new Error('Unknown/duplicate turn prompt call');
  const suiteTurn = callable(suiteTree, 'buildTurnPrompt');
  const trusted = one(suiteTurn.body.statements.filter(item => ts.isVariableStatement(item)
    && item.declarationList.declarations.some(declaration => declaration.name.getText(suiteTree) === 'trustedPolicyLines')), 'suite trustedPolicyLines');
  const suiteSystem = one(suiteTurn.body.statements.filter(item => ts.isVariableStatement(item)
    && item.declarationList.declarations.some(declaration => declaration.name.getText(suiteTree) === 'systemPrompt')), 'suite systemPrompt');
  const injection = `${trusted.getText(suiteTree)}\n${suiteSystem.getText(suiteTree)}`;
  patch.node(statement, bundled ? await js(injection) : injection, 'turn canonical policy selection');
  if (!bundled) {
    const imports = patch.tree.statements.filter(item => ts.isImportDeclaration(item) && item.moduleSpecifier.text === 'claude-to-im/architecture');
    if (imports.length !== 0 || /import[^;]*\bgetAgentPolicyPromptLines\b/u.test(source)) throw new Error('Unknown/duplicate provider architecture import');
    patch.add(0, 0, "import { getAgentPolicyPromptLines } from 'claude-to-im/architecture';\n", 'stable architecture import');
  }
  return patch.finish();
}

function patchAuthorizationWording(source) {
  const patch = new Edits(source), guard = callable(patch.tree, 'extractFeishuCliUserAuthorizationPolicyViolation');
  const prefix = '未发起飞书用户授权：', replacement = '飞书用户授权未交付：';
  const expected = [
    prefix + '`--recommend` 会扩展为一组推荐权限，范围仍然过宽。请先执行目标 API 或查看 schema，只申请当前动作缺少的一个精确 scope。',
    prefix + '按 domain 授权会一次加入整组业务权限。请改为当前动作真实缺少的一个 `--scope`。',
    prefix + '没有提供当前动作需要的精确 scope。请先取得真实 missing_scope 证据。',
    prefix + '本次同时请求了 ', prefix,
  ];
  const messages = nodesMatching(guard, node => (ts.isStringLiteral(node) || ts.isTemplateHead(node)) && node.text.startsWith(prefix));
  if (messages.length !== 5 || expected.some(text => messages.filter(node => node.text === text).length !== 1)) throw new Error('Unknown/duplicate fixed authorization wording');
  const escaped = text => [...text].map(character => `\\u${character.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`).join('');
  for (const node of messages) {
    const raw = node.getText(patch.tree), old = raw.slice(1).startsWith(prefix) ? prefix : escaped(prefix);
    if (!raw.slice(1).startsWith(old)) throw new Error('Unknown authorization string encoding');
    const start = node.getStart(patch.tree) + 1;
    patch.add(start, start + old.length, old === prefix ? replacement : escaped(replacement), 'fixed post-execution authorization wording');
  }
  return patch.finish();
}

function sourceFunction(source, name, className) {
  const tree = treeFor(source), node = callable(tree, name, className);
  return node.getText(tree);
}

function updateCallable(patch, name, transform, className) {
  const node = callable(patch.tree, name, className);
  const original = node.getText(patch.tree).replace(/\r\n/gu, '\n');
  const changed = transform(original);
  const newline = patch.source.includes('\r\n') ? '\r\n' : '\n';
  patch.node(node, changed.replace(/\r?\n/gu, newline), `${className || 'function'}.${name}`);
}

function markdownSource(source, suiteMarkdown) {
  const patch = new Edits(source);
  if (nodesMatching(patch.tree, node => ts.isFunctionDeclaration(node) && node.name?.text === 'escapeFeishuPlainText').length) throw new Error('Duplicate plain-text presentation helper');
  const escape = sourceFunction(suiteMarkdown, 'escapeFeishuPlainText');
  const suiteTree = treeFor(suiteMarkdown);
  const options = one(suiteTree.statements.filter(node => ts.isInterfaceDeclaration(node) && node.name.text === 'FeishuCardPresentationOptions'), 'suite presentation options').getText(suiteTree);
  updateCallable(patch, 'buildCardContent', original => {
    if (!original.includes('cardHero?: FeishuCardHeroImage,') || !original.includes('renderFeishuMarkdownMentions(text, mentions)')) throw new Error('Unknown live card renderer');
    const signatureEnd = original.indexOf('  const elements:');
    if (signatureEnd < 0) throw new Error('Unknown live card elements');
    const signature = original.slice(0, signatureEnd);
    return `${escape}\n\n${options}\n\n${replaceOnce(signature, '  cardHero?: FeishuCardHeroImage,\n', '  cardHero?: FeishuCardHeroImage,\n  presentation: FeishuCardPresentationOptions = {},\n')}  return buildFinalCardJson(text, [], null, undefined, mentions, undefined, cardHero, { ...presentation, preserveMessageContent: true });\n}`;
  });
  updateCallable(patch, 'buildFinalCardJson', original => {
    let changed = replaceOnce(original, '  cardHero?: FeishuCardHeroImage,\n', '  cardHero?: FeishuCardHeroImage,\n  presentation: FeishuCardPresentationOptions = {},\n');
    const before = "  let content = stripStandaloneCompletionMarkLines(preprocessFeishuMarkdown(extractStreamingFinalResponse(text)));\n  if (!content.trim()) {\n    content = '未完成：模型没有返回可展示结果。';\n  }\n  const effectiveStatus = inferVisibleFinalCardStatus(footer?.status || '', content);\n  const splitContent = splitFinalCardContentForDisplay(content);\n  const titledContent = extractFinalCardTitleAndBody(splitContent.result || content);";
    const suiteFinal = sourceFunction(suiteMarkdown, 'buildFinalCardJson').replace(/\r\n/gu, '\n');
    const from = suiteFinal.indexOf('  const preserveMessageContent = presentation.preserveLiteralText || presentation.preserveMessageContent;');
    const to = suiteFinal.indexOf('\n\n  elements.push({', from);
    if (from < 0 || to < 0) throw new Error('Unknown suite literal presentation branch');
    changed = replaceOnce(changed, before, suiteFinal.slice(from, to), 'final literal content mapping');
    const badge = "  elements.push({\n    tag: 'markdown',\n    content: buildFinalEvidenceSummary(effectiveStatus, tools),\n    text_align: 'left',\n    text_size: 'notation',\n  });";
    return replaceOnce(changed, badge, `  if (footer || tools.length > 0 || summary || agentProgress) {\n${badge.split('\n').map(line => '  ' + line).join('\n')}\n  }`, 'real execution metadata evidence gate');
  });
  return patch.finish();
}

function adapterSource(source, suiteAdapter) {
  const patch = new Edits(source);
  const imports = patch.tree.statements.filter(node => ts.isImportDeclaration(node) && node.moduleSpecifier.text === '../markdown/feishu.js');
  const markdownImport = one(imports, 'adapter markdown import');
  if (markdownImport.getText(patch.tree).includes('escapeFeishuPlainText')) throw new Error('Duplicate adapter plain-text import');
  patch.node(markdownImport, replaceOnce(markdownImport.getText(patch.tree), '  htmlToFeishuMarkdown,', '  htmlToFeishuMarkdown,\n  escapeFeishuPlainText,\n  type FeishuCardPresentationOptions,'), 'adapter presentation imports');
  const suiteTree = treeFor(suiteAdapter);
  for (const name of ['sendAsCard', 'sendAsPost', 'sendDirectMessage', 'sendConversationMessage']) {
    const suiteMethod = callable(suiteTree, name, 'FeishuAdapter').getText(suiteTree);
    if (!suiteMethod.includes(name === 'sendAsPost' ? 'plainText' : name === 'sendAsCard' ? 'presentation' : 'preserveLiteralText')) throw new Error(`Suite presentation method missing: ${name}`);
  }
  updateCallable(patch, 'sendAsCard', original => {
    let changed = replaceOnce(original, '    cardHero?: FeishuCardHeroImage,\n', "    cardHero?: FeishuCardHeroImage,\n    receiveIdType: 'chat_id' | 'open_id' | 'user_id' | 'union_id' = 'chat_id',\n    plainText = text,\n    presentation: FeishuCardPresentationOptions = {},\n");
    changed = replaceOnce(changed, 'buildCardContent(text, mentions, cardHero)', 'buildCardContent(text, mentions, cardHero, presentation)');
    changed = replaceOnce(changed, "params: { receive_id_type: 'chat_id' }", 'params: { receive_id_type: receiveIdType }');
    changed = replaceOnce(changed, 'this.sendAsCard(chatId, text, undefined, mentions, cardHero)', 'this.sendAsCard(chatId, text, undefined, mentions, cardHero, receiveIdType, plainText, presentation)');
    return replaceOnce(changed, 'this.sendAsPost(chatId, text, replyToMessageId, mentions)', 'this.sendAsPost(chatId, text, replyToMessageId, mentions, receiveIdType, plainText)');
  }, 'FeishuAdapter');
  updateCallable(patch, 'sendAsPost', original => {
    let changed = replaceOnce(original, '    mentions: OutboundMention[] = [],\n', "    mentions: OutboundMention[] = [],\n    receiveIdType: 'chat_id' | 'open_id' | 'user_id' | 'union_id' = 'chat_id',\n    plainText = text,\n");
    const anchor = "params: { receive_id_type: 'chat_id' }";
    if (changed.split(anchor).length !== 3) throw new Error('Unknown/duplicate post recipient wiring');
    changed = changed.replaceAll(anchor, 'params: { receive_id_type: receiveIdType }');
    changed = replaceOnce(changed, 'this.sendAsPost(chatId, text, undefined, mentions)', 'this.sendAsPost(chatId, text, undefined, mentions, receiveIdType, plainText)');
    changed = replaceOnce(changed, '        text,\n        mentions,', '        text: plainText,\n        mentions,');
    return replaceOnce(changed, 'this.buildFeishuTextPayload(text, fallbackMessage)', 'this.buildFeishuTextPayload(plainText, fallbackMessage)');
  }, 'FeishuAdapter');
  const normalizationBefore = "    const messageText = request.parseMode === 'Markdown'\n      ? preprocessFeishuMarkdown(body)\n      : body;";
  const normalizationAfter = "    const messageText = request.parseMode === 'HTML'\n      ? htmlToFeishuMarkdown(body)\n      : request.parseMode === 'Markdown' ? preprocessFeishuMarkdown(body) : escapeFeishuPlainText(body);";
  updateCallable(patch, 'sendDirectMessage', original => {
    let changed = replaceOnce(original, normalizationBefore, normalizationAfter);
    const from = changed.indexOf('    const data = verifiedStickerKey'), to = changed.indexOf('\n\n    try {', from);
    if (from < 0 || to < 0) throw new Error('Unknown direct-message text payload');
    changed = changed.slice(0, from) + changed.slice(to);
    changed = replaceOnce(changed, '    try {\n', "    try {\n      if (!verifiedStickerKey) {\n        const result = await this.sendAsCard(resolved.userId, messageText, undefined, [], undefined, receiveIdType, body, {\n          preserveLiteralText: request.parseMode !== 'Markdown' && request.parseMode !== 'HTML',\n        });\n        return result.ok ? {\n          ...result,\n          targetUserId: resolved.userId,\n          targetDisplayName: resolved.name || targetText,\n        } : result;\n      }\n");
    return replaceOnce(changed, '        data,\n', "        data: {\n          receive_id: resolved.userId,\n          msg_type: 'sticker',\n          content: JSON.stringify({ file_key: verifiedStickerKey }),\n        },\n");
  }, 'FeishuAdapter');
  updateCallable(patch, 'sendConversationMessage', original => {
    let changed = replaceOnce(original, normalizationBefore, normalizationAfter);
    const from = changed.indexOf("    const data = request.parseMode === 'Markdown'"), to = changed.indexOf('\n\n    try {', from);
    if (from < 0 || to < 0) throw new Error('Unknown cross-conversation text payload');
    changed = changed.slice(0, from) + changed.slice(to);
    changed = replaceOnce(changed, "      const res = await this.restClient.im.message.create({\n        params: { receive_id_type: receiveIdType },\n        data,\n      });\n      if (res?.data?.message_id) {\n        return {\n          ok: true,\n          messageId: res.data.message_id,", "      const result = await this.sendAsCard(targetId, messageText, undefined, [], undefined, receiveIdType, body, {\n        preserveLiteralText: request.parseMode !== 'Markdown' && request.parseMode !== 'HTML',\n      });\n      if (result.ok) {\n        return {\n          ...result,");
    return replaceOnce(changed, "      return { ok: false, error: res?.msg || 'Feishu cross-conversation message send failed' };", '      return result;');
  }, 'FeishuAdapter');
  const send = callable(patch.tree, 'send', 'FeishuAdapter');
  const condition = one(nodesMatching(send, node => ts.isIfStatement(node)
    && node.expression.getText(patch.tree) === "message.parseMode === 'Markdown' || message.feishuCardHero"), 'ordinary HTML card route');
  patch.node(condition.expression, "message.parseMode === 'Markdown' || message.parseMode === 'HTML' || message.feishuCardHero", 'ordinary HTML card route');
  return patch.finish();
}

async function compiledCallable(source, name, className) {
  let original = sourceFunction(source, name, className);
  if (!className) original = original.replace(/^export /u, '');
  const compiled = await js(className ? `class ${className} {\n${original}\n}` : original);
  let result = sourceFunction(compiled, name, className);
  if (className) {
    const aliases = {
      cleanMentionName: 'cleanFeishuMentionName', normalizeMentionAlias: 'normalizeFeishuMentionAlias',
      inferDirectMessageReceiveIdType: 'inferFeishuDirectMessageReceiveIdType', resolveOutboundMentionTarget: 'resolveFeishuOutboundMentionTarget',
    };
    const wrapper = new Edits(`class ${className} { ${result} }`);
    for (const call of nodesMatching(wrapper.tree, node => ts.isCallExpression(node) && ts.isIdentifier(node.expression) && Object.hasOwn(aliases, node.expression.text))) {
      wrapper.node(call.expression, aliases[call.expression.text], 'approved imported mention helper alias');
    }
    result = sourceFunction(wrapper.finish(), name, className);
  }
  return result;
}

async function canonicalCallable(source, name, className) {
  const tree = treeFor(source), node = callable(tree, name, className);
  let text = node.getText(tree);
  for (const parameter of node.parameters) {
    const name = parameter.name.getText(tree);
    if (name === 'text3') text = text.replace(/\btext3\b/gu, 'text');
  }
  return compiledCallable(className ? `class ${className} { ${text} }` : text.replace(/^export /u, ''), name, className);
}

async function mapCompiledCallables(bundle, beforeSource, afterSource, names, className, additions = []) {
  const patch = new Edits(bundle);
  for (const name of names) {
    const existing = callable(patch.tree, name, className);
    const before = await canonicalCallable(beforeSource, name, className);
    const actual = await canonicalCallable(bundle, name, className);
    const shape = text => {
      const visit = node => {
        const children = [];
        ts.forEachChild(node, child => { children.push(visit(child)); });
        return [node.kind, ts.isIdentifier(node) || ts.isLiteralExpression(node) || ts.isTemplateLiteralToken(node) ? node.text : '', children];
      };
      return JSON.stringify(visit(treeFor(className ? `class ${className} { ${text} }` : text)));
    };
    if (shape(before) !== shape(actual)) throw new Error(`Unknown daemon callable baseline: ${className || 'function'}.${name}`);
    patch.node(existing, await compiledCallable(afterSource, name, className), `compiled ${className || 'function'}.${name}`);
  }
  for (const name of additions) {
    if (nodesMatching(patch.tree, node => ts.isFunctionDeclaration(node) && node.name?.text === name).length !== 0) throw new Error(`Duplicate daemon helper: ${name}`);
    const anchor = callable(patch.tree, names[0], className);
    patch.add(anchor.getStart(patch.tree), anchor.getStart(patch.tree), (await compiledCallable(afterSource, name)) + '\n', `new ${name}`);
  }
  return patch.finish();
}

// These two mappers are deliberately closed to the current delivery functions.
// No plan can supply replacement source, an arbitrary function, or an anchor.
async function patchMarkdown(source, suiteMarkdown, bundled = false, baseline) {
  if (!bundled) return markdownSource(source, suiteMarkdown);
  return mapCompiledCallables(source, baseline, markdownSource(baseline, suiteMarkdown), ['buildCardContent', 'buildFinalCardJson'], undefined, ['escapeFeishuPlainText']);
}

async function patchAdapter(source, suiteAdapter, bundled = false, baseline) {
  if (!bundled) return adapterSource(source, suiteAdapter);
  const patched = adapterSource(baseline, suiteAdapter);
  const updated = await mapCompiledCallables(source, baseline, patched, ['sendAsCard', 'sendAsPost', 'sendDirectMessage', 'sendConversationMessage'], 'FeishuAdapter');
  const patch = new Edits(updated), send = callable(patch.tree, 'send', 'FeishuAdapter');
  const condition = one(nodesMatching(send, node => ts.isIfStatement(node)
    && node.expression.getText(patch.tree) === 'message.parseMode === "Markdown" || message.feishuCardHero'), 'daemon ordinary HTML card route');
  patch.node(condition.expression, 'message.parseMode === "Markdown" || message.parseMode === "HTML" || message.feishuCardHero', 'daemon ordinary HTML card route');
  return patch.finish();
}

export async function expectedPresentationCandidates(before, { suiteRoot = defaultSuiteRoot, liveRegistry } = {}) {
  const sources = new Map(await Promise.all(sourceFiles.map(async name => [name, await fs.readFile(await checkedPath(suiteRoot, name), 'utf8')])));
  const [registry, markdown, adapter, engine, provider] = sourceFiles.map(name => sources.get(name));
  if (JSON.stringify(policyLines(registry)) !== JSON.stringify(policyLines(liveRegistry))) throw new Error('Live canonical Feishu policy differs from suite');
  const candidates = new Map();
  const transformers = [source => patchMarkdown(source, markdown), source => patchAdapter(source, adapter), source => wireEngine(source, engine), patchAuthorizationWording];
  for (let index = 0; index < coreModules.length; index++) {
    const name = coreModules[index], sourceKey = `core/src/lib/bridge/${name}.ts`;
    const patched = await transformers[index](before.get(sourceKey));
    candidates.set(sourceKey, patched);
    candidates.set(`core/dist/lib/bridge/${name}.js`, await js(patched));
  }
  candidates.set('runtime/src/codex-provider.ts', await wireProvider(before.get('runtime/src/codex-provider.ts'), provider));
  let daemon = before.get('runtime/dist/daemon.mjs');
  if (JSON.stringify(policyLines(registry)) !== JSON.stringify(policyLines(daemon))) throw new Error('Daemon canonical Feishu policy differs from suite');
  daemon = await patchMarkdown(daemon, markdown, true, before.get('core/src/lib/bridge/markdown/feishu.ts'));
  daemon = await patchAdapter(daemon, adapter, true, before.get('core/src/lib/bridge/adapters/feishu-adapter.ts'));
  daemon = wireEngine(daemon, engine);
  daemon = patchAuthorizationWording(daemon);
  candidates.set('runtime/dist/daemon.mjs', await wireProvider(daemon, provider, true));
  return { candidates, sourceHashes: Object.fromEntries([...sources].map(([name, text]) => [name, digest(text)])) };
}

export async function preparePresentationPatch(options) {
  const { liveCore, liveRuntime, suiteRoot = defaultSuiteRoot } = options;
  const root = path.resolve(options.outputRoot || await fs.mkdtemp(path.join(os.tmpdir(), 'cti-feishu-presentation-')));
  if ([liveCore, liveRuntime].some(target => root === path.resolve(target) || inside(target, root) || inside(root, path.resolve(target)))) throw new Error('Preparation directory overlaps live roots');
  await fs.mkdir(root, { recursive: true });
  if ((await fs.readdir(root)).length !== 0) throw new Error('Presentation preparation directory must be empty');
  const before = new Map();
  for (const name of presentationTargets) {
    const [area, ...parts] = name.split('/');
    before.set(name, await fs.readFile(await checkedPath(area === 'core' ? liveCore : liveRuntime, parts.join('/')), 'utf8'));
  }
  const registryFile = await checkedPath(liveCore, 'src/lib/bridge/agent-architecture.ts');
  const liveRegistry = await fs.readFile(registryFile, 'utf8');
  const { candidates, sourceHashes } = await expectedPresentationCandidates(before, { suiteRoot, liveRegistry });
  const files = [];
  for (const name of presentationTargets) {
    const [area, ...parts] = name.split('/'), relative = parts.join('/');
    for (const [directory, bytes] of [['before', before.get(name)], ['candidate', candidates.get(name)]]) {
      const file = await checkedPath(root, path.join(directory, area, relative), true);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, bytes, { encoding: 'utf8', flag: 'wx' });
    }
    files.push({ area, relative, beforeHash: digest(before.get(name)), afterHash: digest(candidates.get(name)) });
  }
  await fs.writeFile(await checkedPath(root, 'registry-before.ts', true), liveRegistry, { flag: 'wx' });
  const plan = { schema, generatedAt: new Date().toISOString(), sourceHashes, registryHash: digest(liveRegistry), files };
  const planHash = digest(JSON.stringify(plan)), planFile = await checkedPath(root, 'plan.json', true);
  await fs.writeFile(planFile, JSON.stringify({ ...plan, planHash }, null, 2), { flag: 'wx' });
  await verifyPresentationPatch({ ...options, suiteRoot, planFile });
  return { planFile, planHash, files: files.length };
}

export async function verifyPresentationPatch(options) {
  const { planFile, liveCore, liveRuntime, suiteRoot = defaultSuiteRoot } = options;
  if (!planFile) throw new Error('PreparedFeishuPresentation plan is required');
  const root = path.dirname(path.resolve(planFile));
  const { planHash, ...plan } = await readJson(await checkedPath(root, path.basename(planFile)));
  if (plan.schema !== schema || digest(JSON.stringify(plan)) !== planHash) throw new Error('Invalid Feishu presentation patch plan');
  if (!Array.isArray(plan.files) || plan.files.length !== presentationTargets.length) throw new Error('Incomplete Feishu presentation targets');
  const seen = new Set(), pending = [], before = new Map();
  for (const item of plan.files) {
    const name = itemKey(item);
    if (!presentationTargets.includes(name) || seen.has(name) || !/^[a-f0-9]{64}$/u.test(item.beforeHash || '') || !/^[a-f0-9]{64}$/u.test(item.afterHash || '')) throw new Error('Unexpected/duplicate Feishu presentation target or hash');
    seen.add(name);
    const target = await checkedPath(item.area === 'core' ? liveCore : liveRuntime, item.relative);
    const candidatePath = await checkedPath(root, path.join('candidate', item.area, item.relative));
    const bytes = await fs.readFile(candidatePath), backup = await fs.readFile(await checkedPath(root, path.join('before', item.area, item.relative)));
    if (digest(bytes) !== item.afterHash || digest(backup) !== item.beforeHash || digest(await fs.readFile(target)) !== item.beforeHash) throw new Error('Presentation input or live baseline changed');
    before.set(name, backup.toString('utf8'));
    pending.push({ item, target, candidatePath, bytes, backup });
  }
  const liveRegistry = await fs.readFile(await checkedPath(liveCore, 'src/lib/bridge/agent-architecture.ts'), 'utf8');
  const registryBackup = await fs.readFile(await checkedPath(root, 'registry-before.ts'), 'utf8');
  if (digest(liveRegistry) !== plan.registryHash || digest(registryBackup) !== plan.registryHash) throw new Error('Live canonical registry baseline changed');
  const expected = await expectedPresentationCandidates(before, { suiteRoot, liveRegistry });
  if (JSON.stringify(expected.sourceHashes) !== JSON.stringify(plan.sourceHashes)) throw new Error('Suite presentation source changed; prepare again');
  for (const entry of pending) {
    if (!entry.bytes.equals(Buffer.from(expected.candidates.get(itemKey(entry.item)), 'utf8'))) throw new Error(`Unexpected code outside approved presentation wiring: ${itemKey(entry.item)}`);
    if (entry.item.relative.endsWith('.js') || entry.item.relative.endsWith('.mjs')) {
      const check = spawnSync(process.execPath, ['--check', entry.candidatePath], { encoding: 'utf8' });
      if (check.status !== 0) throw new Error(`Presentation candidate syntax failed: ${entry.item.relative}: ${check.stderr}`);
    }
  }
  return { root, plan, planHash, pending };
}

async function verifyPresentationIntegrationReceipts({ root, plan, planHash }) {
  const daemonHash = plan.files.find(item => itemKey(item) === 'runtime/dist/daemon.mjs').afterHash;
  const providerHash = plan.files.find(item => itemKey(item) === 'runtime/src/codex-provider.ts').afterHash;
  const receipts = [];
  for (const [relative, expectedSchema, provider] of [
    ['presentation-integration-receipt.json', 'codex-im-suite/feishu-presentation-integration/v1', false],
    ['provider-integration-receipt.json', 'codex-im-suite/feishu-auth-provider-integration/v1', true],
  ]) {
    const bytes = await fs.readFile(await checkedPath(root, relative));
    const receipt = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/u, ''));
    if (receipt.schema !== expectedSchema || receipt.ok !== true || receipt.planHash !== planHash
      || receipt.candidateDaemonSha256 !== daemonHash || (provider && receipt.candidateProviderSha256 !== providerHash)
      || receipt.actualCandidateFunctionsExecuted !== true || receipt.productionModuleStarted !== false
      || receipt.platformApiCalled !== false || receipt.authorizationStarted !== false
      || !Array.isArray(receipt.tests) || receipt.tests.length === 0
      || receipt.tests.some(item => typeof item?.name !== 'string' || !item.name.trim() || item.ok !== true)
      || new Set(receipt.tests.map(item => item.name)).size !== receipt.tests.length) {
      throw new Error(`Missing/invalid candidate integration evidence: ${relative}`);
    }
    receipts.push({ file: relative, sha256: digest(bytes), tests: receipt.tests.length });
  }
  return receipts;
}

export async function assertPresentationBridgeStopped(ctiHome) {
  for (const name of ['bridge.pid', 'bridge-supervisor.pid']) {
    const bytes = await readOptional(await checkedPath(ctiHome, path.join('runtime', name), true));
    if (!bytes) continue;
    const pid = Number(bytes.toString('utf8').trim());
    if (!Number.isInteger(pid) || pid <= 0) throw new Error(`Invalid Bridge PID file: ${name}`);
    try { process.kill(pid, 0); } catch (error) { if (error.code === 'ESRCH') continue; throw error; }
    throw new Error('Bridge/supervisor is running; stop through daemon.ps1 before applying the presentation patch');
  }
}

async function atomicReplace(file, bytes) {
  const temporary = `${file}.feishu-presentation-${crypto.randomUUID()}.tmp`;
  try { await fs.writeFile(temporary, bytes, { flag: 'wx' }); await fs.rename(temporary, file); }
  finally { await fs.rm(temporary, { force: true }); }
}

export async function applyPresentationPatch(options) {
  const ctiHome = options.ctiHome || path.join(os.homedir(), '.claude-to-im');
  await assertPresentationBridgeStopped(ctiHome);
  const lockPath = await checkedPath(options.liveRuntime, '.feishu-presentation-deployment.lock', true);
  let lock;
  try { lock = await fs.open(lockPath, 'wx'); } catch (error) { if (error.code === 'EEXIST') throw new Error('Another presentation deployment holds the lock'); throw error; }
  const written = [], receipts = [];
  const lockBytes = Buffer.from(JSON.stringify({ pid: process.pid, nonce: crypto.randomUUID(), startedAt: new Date().toISOString() }));
  try {
    await lock.writeFile(lockBytes);
    const { root, plan, planHash, pending } = await verifyPresentationPatch(options);
    const integrationReceipts = await verifyPresentationIntegrationReceipts({ root, plan, planHash });
    const checkDeploymentGates = async () => {
      await assertPresentationBridgeStopped(ctiHome);
      if (!(await fs.readFile(await checkedPath(options.liveRuntime, '.feishu-presentation-deployment.lock'))).equals(lockBytes)) throw new Error('Presentation deployment lock ownership changed');
      if (digest(await fs.readFile(await checkedPath(options.liveCore, 'src/lib/bridge/agent-architecture.ts'))) !== plan.registryHash) throw new Error('Live canonical registry changed during deployment');
    };
    for (const entry of pending) {
      await options.beforeWrite?.(entry.item, written.length);
      await checkDeploymentGates();
      await checkedPath(entry.item.area === 'core' ? options.liveCore : options.liveRuntime, entry.item.relative);
      if (digest(await fs.readFile(entry.target)) !== entry.item.beforeHash) throw new Error('Live presentation target changed during deployment');
      written.push(entry);
      await atomicReplace(entry.target, entry.bytes);
      if (digest(await fs.readFile(entry.target)) !== entry.item.afterHash) throw new Error('Deployed presentation hash mismatch');
    }
    const receipt = { ...plan, planHash, integrationReceipts, mode: 'feishu-presentation-only', appliedAt: new Date().toISOString(), backupRoot: path.join(root, 'before') };
    const receiptBytes = Buffer.from(JSON.stringify(receipt, null, 2));
    for (const [receiptRoot, relative] of [[options.liveRuntime, 'feishu-presentation-deployment-receipt.json'], [root, 'applied-receipt.json']]) {
      const file = await checkedPath(receiptRoot, relative, true), backup = await readOptional(file);
      await options.beforeReceipt?.(relative);
      await checkDeploymentGates();
      await checkedPath(receiptRoot, relative, true);
      if (!equalOptionalBytes(await readOptional(file), backup)) throw new Error('Concurrent presentation receipt change');
      receipts.push({ file, root: receiptRoot, relative, backup, bytes: receiptBytes });
      await atomicReplace(file, receiptBytes);
    }
    return receipt;
  } catch (error) {
    const failures = [];
    for (const entry of [...receipts].reverse()) {
      try {
        await checkedPath(entry.root, entry.relative, true);
        const current = await readOptional(entry.file);
        if (!equalOptionalBytes(current, entry.bytes) && !equalOptionalBytes(current, entry.backup)) throw new Error('Concurrent edit blocks presentation receipt rollback');
        if (entry.backup) await atomicReplace(entry.file, entry.backup); else await fs.rm(entry.file, { force: true });
      } catch (failure) { failures.push(failure); }
    }
    for (const entry of [...written].reverse()) {
      try {
        await checkedPath(entry.item.area === 'core' ? options.liveCore : options.liveRuntime, entry.item.relative);
        const currentHash = digest(await fs.readFile(entry.target));
        if (![entry.item.beforeHash, entry.item.afterHash].includes(currentHash)) throw new Error('Concurrent edit blocks presentation rollback');
        await atomicReplace(entry.target, entry.backup);
      } catch (failure) { failures.push(failure); }
    }
    if (failures.length) throw new AggregateError([error, ...failures], 'Presentation rollback needs attention; backups retained');
    throw error;
  } finally {
    await lock.close();
    const currentLock = await readOptional(await checkedPath(options.liveRuntime, '.feishu-presentation-deployment.lock', true));
    if (equalOptionalBytes(currentLock, lockBytes)) await fs.rm(lockPath, { force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const options = { liveCore: path.join(os.homedir(), '.codex/skills/claude-to-im-core'), liveRuntime: path.join(os.homedir(), '.codex/skills/claude-to-im'), ctiHome: process.env.CTI_HOME || path.join(os.homedir(), '.claude-to-im') };
  const mode = process.argv[2];
  let result;
  if (mode === 'prepare' && !process.argv[3]) result = await preparePresentationPatch(options);
  else if (['verify', 'apply'].includes(mode) && process.argv[3] && !process.argv[4]) {
    const configured = { ...options, planFile: process.argv[3] };
    result = mode === 'apply' ? await applyPresentationPatch(configured) : await verifyPresentationPatch(configured);
  } else throw new Error('Usage: prepare | verify|apply <PreparedFeishuPresentation plan.json>');
  console.log(JSON.stringify({ ok: true, mode, planFile: result.planFile, planHash: result.planHash, files: result.plan?.files.length || result.files.length || result.files }));
}
