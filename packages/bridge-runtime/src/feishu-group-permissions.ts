import fs from 'node:fs';
import path from 'node:path';
import { groupDenials, parseGroupPermissionSnapshot, type GroupFeature } from '@codex-im-suite/contracts/group-permissions';
import { assertUnredirectedPath, readBoundedIsolationFile } from './artifacts/isolation-lease.js';
import { parseStrictJsonRecord } from './strict-json-record.js';

/** Shared with the selected panel's versioned file. No daemon-side writer or fallback to an empty policy on failure. */
export function createFeishuGroupLimits(ctiHome: string) {
  const file = path.join(ctiHome, 'data', 'feishu-group-permissions.json');
  return (chatId: string, userId?: string): ReadonlySet<GroupFeature> => {
    assertUnredirectedPath(file, true);
    if (!fs.lstatSync(file, { throwIfNoEntry: false })) return new Set();
    const snapshot = parseGroupPermissionSnapshot(parseStrictJsonRecord(readBoundedIsolationFile(file, 4 * 1024 * 1024)));
    return groupDenials(snapshot.groups.find(group => group.chatId === chatId), userId);
  };
}
