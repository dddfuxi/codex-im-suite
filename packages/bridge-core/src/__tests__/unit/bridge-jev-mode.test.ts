import assert from 'node:assert/strict';
import test from 'node:test';
import { getJevChatMode, isJevPureModeEnabled, setJevChatMode, shouldUseJevSuffix } from '../../lib/bridge/application/jev-mode.js';
import { buildBridgeCommandHelpLines } from '../../lib/bridge/application/command-help.js';

test('Jev chat mode is isolated by channel and chat and can be disabled', () => {
  setJevChatMode('feishu', 'chat-a', 'pure');
  assert.equal(getJevChatMode('feishu', 'chat-a'), 'pure');
  assert.equal(isJevPureModeEnabled('feishu', 'chat-a'), true);
  assert.equal(isJevPureModeEnabled('telegram', 'chat-a'), false);
  assert.equal(isJevPureModeEnabled('feishu', 'chat-b'), false);

  setJevChatMode('feishu', 'chat-a', 'explicit');
  assert.equal(isJevPureModeEnabled('feishu', 'chat-a'), false);
  assert.equal(getJevChatMode('feishu', 'chat-a'), 'explicit');

  setJevChatMode('feishu', 'chat-a', null);
  assert.equal(getJevChatMode('feishu', 'chat-a'), null);
  assert.equal(shouldUseJevSuffix(null, true), false);
  assert.equal(shouldUseJevSuffix('explicit', true), true);
  assert.equal(shouldUseJevSuffix('pure', true), false);
  assert.equal(shouldUseJevSuffix('explicit', false), false);
});

test('shared help describes the active Agent and does not advertise reverted Jev commands', () => {
  const help = buildBridgeCommandHelpLines().join('\n');
  assert.match(help, /当前配置的 Agent/u);
  assert.match(help, /\/start/u);
  assert.doesNotMatch(help, /jev|Claude|CodePilot/iu);
  assert.match(help, /\/feishu.*Owner/u);
  assert.match(help, /\/status.*Operator/u);
  assert.match(help, /\/help/u);
});
