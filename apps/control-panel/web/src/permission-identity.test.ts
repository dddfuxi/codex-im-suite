import assert from 'node:assert/strict';
import { test } from 'node:test';
import { feishuPersonName, permissionConfirmation, permissionWriteName, shortOpenId } from './permission-identity.js';

const person = { channelType: 'feishu', userId: 'ou_abc1234567890', displayName: '小林' };

test('normal role edits do not persist a projected Feishu name and confirmations distinguish homonyms by full ID', () => {
  const sameName = { ...person, userId: 'ou_def1234567890' };
  assert.equal(shortOpenId(person.userId), '…1234567890');
  assert.equal(permissionConfirmation(person), '小林 (ou_abc1234567890)');
  assert.notEqual(permissionConfirmation(sameName), permissionConfirmation(person));
  assert.equal(permissionWriteName(person, 'viewer'), '');
  assert.equal(permissionWriteName(person, ''), '小林');
  assert.equal(permissionWriteName({ ...person, channelType: 'telegram' }, 'viewer'), '小林');
});

test('account IDs and misleading control characters do not become a Feishu display name', () => {
  for (const displayName of [person.userId, '  ou_other  ', 'oc_group', '名字\u202e反转', '第一行\n管理员', '  ']) {
    assert.equal(feishuPersonName(displayName, person.userId), '');
    assert.equal(permissionConfirmation({ ...person, displayName }), person.userId);
  }
});
