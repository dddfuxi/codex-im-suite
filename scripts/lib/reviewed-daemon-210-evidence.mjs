import { createHash } from 'node:crypto';

// This recipe is specific to the reviewed 2.0.4 bundle. It reads no paths and
// does not load either daemon. Every edit addresses the unmodified preimage.
const digest = text => createHash('sha256').update(text, 'utf8').digest('hex');
const baselineHash = '6fc3e0bef8a5a1f75b833359ded0c38610e4a62ccc9dfe4a23c7ede06dd82885';

function unique(text, marker) {
  const index = text.indexOf(marker);
  if (index < 0 || text.indexOf(marker, index + 1) >= 0) {
    throw new Error('Missing or ambiguous evidence anchor: ' + marker.slice(0, 90));
  }
  return index;
}

function section(text, start, end) {
  const offset = unique(text, start);
  const limit = unique(text, end);
  if (limit <= offset) throw new Error('Reversed evidence anchors: ' + start);
  return text.slice(offset, limit);
}

function body(text, start, closing = '\n}\n') {
  const offset = unique(text, start);
  const limit = text.indexOf(closing, offset + start.length);
  if (limit < 0) throw new Error('Missing evidence boundary: ' + start);
  return text.slice(offset, limit + closing.length);
}

export function evidenceChanges(baseline, built) {
  if (digest(baseline) !== baselineHash) throw new Error('Expected 2.0.4 evidence baseline.');
  const changes = [];
  function add(id, before, after) {
    unique(baseline, before);
    changes.push({ id: 'evidence.' + id, before, after });
  }
  // The helper has no module state. Declare the bundled ledger at top level
  // rather than importing a later version's unrelated __esm initializer.
  for (const name of ['sseEvent', 'classifyToolResultQuality', 'normalizeToolEvidenceName']) {
    const marker = 'function ' + name + '(';
    if (body(baseline, marker) !== body(built, marker)) throw new Error('Unreviewed helper: ' + name);
  }
  for (const name of ['successfulEvidenceName', 'ToolEvidenceLedger', 'emitCodexToolReceipt']) {
    if (baseline.includes(name)) throw new Error('Existing evidence symbol: ' + name);
  }
  const classifier = body(baseline, 'function classifyToolResultQuality(');
  const ledger = body(built, '    ToolEvidenceLedger = class {', '\n    };\n').replace(/^    /gmu, '');
  add('shared-receipts', classifier, classifier + body(built, 'function successfulEvidenceName(')
    + 'var ' + ledger + body(built, 'function emitCodexToolReceipt('));
  for (const name of ['shouldRequireToolEvidenceByDefault', 'hasUnityMcpToolEvidence']) {
    const marker = 'function ' + name + '(';
    add(name, body(baseline, marker), body(built, marker));
  }
  // Leave out the development-only editor-process classifier.
  const family = text => body(text, 'function hasRequiredToolFamilyEvidence(');
  const oldFamily = family(baseline);
  const nextFamily = family(built);
  add('required-family', oldFamily.slice(unique(oldFamily, '  if (toolNames.length === 0)')),
    nextFamily.slice(unique(nextFamily, '  const families = new Set(requirement.requiredToolFamilies.')));

  const stream = text => body(text, 'async function consumeStream(');
  const oldStream = stream(baseline);
  const nextStream = stream(built);
  const localsEnd = '  let assistantStorageContent = "";';
  add('stream-state', section(oldStream, '  const seenToolResultIds = ', localsEnd),
    section(nextStream, '  const permissionRequests = [];', localsEnd));
  const toolEvents = text => section(text, '          case "tool_use": {', '          case "permission_request": {');
  add('stream-events', toolEvents(oldStream), toolEvents(nextStream));

  for (const mode of ['sdk', 'cli']) {
    const marker = mode === 'sdk' ? '      handleCompletedItem(controller, item, prependAgentMessageSeparator'
      : '      handleCompletedItem(controller, item, markText)';
    const cases = text => section(body(text, marker, '\n      }\n'), '          case "command_execution":',
      mode === 'sdk' ? '          case "reasoning":' : '\n        }\n');
    let after = cases(built);
    if (mode === 'sdk') {
      // The baseline SDK does not have the development-only screenshot slot.
      const call = 'emitCodexToolReceipt(controller, item, mcpOutput, screenshot, managedScreenshotTurn);';
      unique(after, call);
      after = after.replace(call, 'emitCodexToolReceipt(controller, item, mcpOutput);');
    }
    add(mode + '-native-terminal', cases(baseline), after);
  }
  // A different helper alias or an unrelated change inside an admitted
  // branch must be reviewed again, even if its anchors still match.
  if (digest(changes.map(change => change.after).join('\0')) !==
      '0c4eadaeab425164dc1edce32ba3e719f21fd50baeaa796eaee9459f8748782a') {
    throw new Error('Unreviewed 2.1.0 evidence code.');
  }
  return changes;
}
