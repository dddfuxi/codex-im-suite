import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GROUP_PERMISSIONS_PROTOCOL, type GroupLimits } from '@codex-im-suite/contracts/group-permissions';
import { GROUP_PRESETS, groupParticipants, groupPeople, groupPreset, groupSessions, parseGroupResponse, savedGroupSnapshot, updateLimits } from './group-permissions-view-model.js';

const group: GroupLimits = { chatId: 'oc_group', denied: [], members: [{ userId: 'ou_one', denied: ['cancel'] }] };
const session = { ...group, displayName: '同名', chatType: 'group', channelType: 'feishu', sessionId: 's1' };

test('the group editor never merges identical labels, private sessions or a stale member response', () => {
  const groups = groupSessions([session, { ...session, chatId: 'oc_private', chatType: 'p2p' }, { ...session, chatId: 'oc_second' },
    { ...session, chatId: 'oc_unrelated', channelType: 'discord' }], [{ ...group, chatId: 'oc_inactive' }]);
  assert.deepEqual(groups.map(item => item.chatId), ['oc_group', 'oc_second', 'oc_inactive']);
  assert.throws(() => groupPeople({ ...session, chatId: 'oc_second' }, session));
  const people = groupPeople({ ...session, people: [{ userId: 'ou_one', displayName: '同名' },
    { userId: 'ou_two', displayName: '同名' }, { userId: 'fake_user' }, { userId: 'ou_robot', senderType: 'bot' }] }, session);
  assert.deepEqual(people.map(person => person.userId), ['ou_one', 'ou_two']);
});

test('group labels use exact Feishu IDs without importing the whole permission directory or overriding a known group name', () => {
  const people = [{ userId: 'ou_One', displayName: 'ou_One' }, { userId: 'ou_two', displayName: '群内昵称' },
    { userId: 'ou_other', displayName: '' }];
  const directory = [
    { channelType: 'feishu', userId: 'ou_one', displayName: '已限制成员' },
    { channelType: 'feishu', userId: 'ou_two', displayName: '通讯录姓名' },
    { channelType: 'discord', userId: 'ou_other', displayName: '另一渠道' },
    { channelType: 'feishu', userId: 'ou_absent', displayName: '群外成员' },
  ];
  const list = (query = '', selected = '') => groupParticipants(people, group.members, directory, selected, query);
  assert.deepEqual(list(), [
    { id: 'ou_One', label: '未获取姓名 · ou_One' },
    { id: 'ou_two', label: '群内昵称 · ou_two' },
    { id: 'ou_other', label: '未获取姓名 · ou_other' },
    { id: 'ou_one', label: '已限制成员 · ou_one' },
  ]);
  assert.deepEqual(list('已限制成员').map(row => row.id), ['ou_one']);
  assert.deepEqual(list('群外成员'), []);
  assert.deepEqual(list('ou_manual'), [{ id: 'ou_manual', label: '未获取姓名 · ou_manual' }]);
  assert.deepEqual(list('另一个搜索', 'ou_manual').map(row => row.id), ['ou_manual']);
});

test('a colliding member name and ID tail still leaves unambiguous selectable destinations', () => {
  const ids = ['ou_aaa0123456789', 'ou_bbb0123456789'];
  const rows = groupParticipants(ids.map(userId => ({ userId, displayName: '重名' })), [], [], '', '');
  assert.deepEqual(rows, ids.map(id => ({ id, label: '重名 · ' + id })));
});

test('presets keep existing member limits and restoring inheritance removes only the selected subject', () => {
  const data = parseGroupResponse({ revision: 'missing', snapshot: { protocol: GROUP_PERMISSIONS_PROTOCOL, groups: [group, { ...group, chatId: 'oc_two' }] } });
  const changed = updateLimits(group, '', GROUP_PRESETS['只读协作']);
  assert.equal(groupPreset(changed.denied), '只读协作');
  assert.equal(changed.denied.includes('tools'), true);
  assert.equal(changed.denied.includes('documents'), false);
  assert.deepEqual(changed.members, group.members);
  assert.deepEqual(savedGroupSnapshot(data, updateLimits(group, 'ou_one', [])).groups.map(item => item.chatId), ['oc_two']);
  assert.equal(data.snapshot.groups[0].members[0].userId, 'ou_one');
  assert.throws(() => parseGroupResponse({ ...data, revision: 'bad' }));
});
