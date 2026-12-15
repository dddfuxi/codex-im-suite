import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createFeishuGroupLimits } from '../feishu-group-permissions.js';

test('group permissions refresh between decisions and fail closed on malformed bytes, redirects and duplicate fields', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-group-config-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const read = createFeishuGroupLimits(root);
  assert.equal(read('oc_team', 'ou_first').size, 0);
  const file = path.join(root, 'data', 'feishu-group-permissions.json');
  fs.mkdirSync(path.dirname(file));
  const good = JSON.stringify({ protocol: 'cti-feishu-group-permissions/v1', groups: [
    { chatId: 'oc_team', denied: ['cancel'], members: [{ userId: 'ou_first', denied: ['attachments'] }] },
  ] });
  fs.writeFileSync(file, good);
  assert.deepEqual([...read('oc_team', 'ou_first')], ['cancel', 'attachments']);
  assert.deepEqual([...read('oc_other', 'ou_first')], []);
  fs.writeFileSync(file, good.replace('cancel', 'documents'));
  assert.deepEqual([...read('oc_team', 'ou_second')], ['documents']);
  for (const text of ['{', good.replace('"groups":', '"groups":[],"groups":'), Buffer.from([0xff]), Buffer.alloc(4 * 1024 * 1024 + 1)]) {
    fs.writeFileSync(file, text);
    assert.throws(() => read('oc_team', 'ou_first'));
  }
  fs.writeFileSync(file, good);
  fs.linkSync(file, path.join(root, 'alias'));
  assert.throws(() => read('oc_team', 'ou_first'));
  fs.renameSync(path.join(root, 'data'), path.join(root, 'redirect'));
  fs.symlinkSync(path.join(root, 'redirect'), path.join(root, 'data'), 'junction');
  assert.throws(() => read('oc_team', 'ou_first'));
});
