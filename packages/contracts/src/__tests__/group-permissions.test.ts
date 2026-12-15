import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { GROUP_FEATURES, GROUP_PERMISSIONS_PROTOCOL, groupDenials, parseGroupPermissionSnapshot } from '../group-permissions.js';

const group = { chatId: 'oc_team', denied: ['attachments'], members: [{ userId: 'ou_test', denied: ['tools'] }] };
const data = { protocol: GROUP_PERMISSIONS_PROTOCOL, groups: [group] };

test('group restrictions are additive and scoped to the exact user in one group', () => {
  const parsed = parseGroupPermissionSnapshot(data);
  assert.deepEqual([...groupDenials(parsed.groups[0], 'ou_test')], ['attachments', 'tools']);
  assert.deepEqual([...groupDenials(parsed.groups[0], 'ou_other')], ['attachments']);
  assert.deepEqual([...groupDenials(undefined, 'ou_test')], []);
  assert.deepEqual([...groupDenials(parsed.groups[0])], [...GROUP_FEATURES]);
  const schema = JSON.parse(fs.readFileSync(new URL('../../schemas/group-permissions.schema.json', import.meta.url), 'utf8'));
  assert.deepEqual(schema.$defs.denied.items.enum, GROUP_FEATURES);
  assert.equal(schema.properties.protocol.const, GROUP_PERMISSIONS_PROTOCOL);
});

test('invalid or ambiguous group configurations do not remove limits', () => {
  for (const value of [
    { ...data, protocol: 'old' }, { ...data, allow: true }, { ...data, groups: [group, group] },
    ...[{ members: [...group.members, ...group.members] }, { denied: ['tools', 'tools'] }, { denied: ['shell'] },
        { chatId: 'ou_team' }, { chatId: 'oc_a..' }, { members: [{ userId: 'Alice', denied: [] }] },
        { members: [{ userId: 'ou_test', denied: [], allow: ['tools'] }] },
        { members: [{ userId: 'ou_test', denied: ['redeliver', 'redeliver'] }] },
    ].map(change => ({ ...data, groups: [{ ...group, ...change }] })),
  ]) assert.throws(() => parseGroupPermissionSnapshot(value), /group_permissions_invalid/u);
});
