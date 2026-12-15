import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { WINDOWS_ISOLATION_PROTOCOL, WINDOWS_ISOLATION_REQUEST_MAX_BYTES, WINDOWS_ISOLATION_OUTPUT_MAX_BYTES,
  type WindowsIsolationOpen, type WindowsIsolationRun, type WindowsIsolationCancel, type WindowsIsolationReady, type WindowsIsolationResult,
  type WindowsIsolationProject, type WindowsIsolationProjected, type WindowsProjectionLimits, type WindowsProjectionToolFile,
  type WindowsProjectionMapping, type WindowsProjectionFile, type WindowsProjectionSnapshot, type WindowsProjectionMount, type WindowsProjectionToolDirectory,
  WINDOWS_ISOLATION_TURN_PROTOCOL, type WindowsIsolationTurnRun, type WindowsIsolationTurnCommandResult, type WindowsIsolationTurnClose,
  type WindowsIsolationTurnReviewed,
} from '../windows-isolation.js';

test('private Windows isolation wire fields and resource limits match the shared schema', () => {
  const schema = JSON.parse(fs.readFileSync(new URL('../../schemas/windows-isolation.schema.json', import.meta.url), 'utf8'));
  const protocol = WINDOWS_ISOLATION_PROTOCOL, requestId = 'a'.repeat(32);
  const opening: WindowsIsolationOpen = { protocol, type: 'open', requestId, leaseDirectory: 'C:\\fixture\\lease', maxActiveProcesses: 32, maxCommittedBytes: 1024 ** 3 };
  const run: WindowsIsolationRun = { protocol, type: 'run', requestId, executable: 'C:\\fixture\\lease\\projection\\bin\\node.exe',
    arguments: [], workingDirectory: 'C:\\fixture\\lease\\projection\\work', environment: {}, timeoutMs: 1000, maxOutputBytes: 1024 };
  const cancel: WindowsIsolationCancel = { protocol, type: 'cancel', requestId };
  const ready: WindowsIsolationReady = { protocol, type: 'ready', requestId, packageSid: 'S-1-15-2-1-2-3-4-5-6-7',
    projectionDirectory: 'C:\\fixture\\lease\\projection', maxActiveProcesses: 32, maxCommittedBytes: 1024 ** 3 };
  const result: WindowsIsolationResult = { protocol, type: 'result', requestId, exitCode: 0, stdout: '', stderr: '', failureCode: null,
    cleanupConfirmed: true, nativeErrorCode: null, profileCreated: true, profileDeleted: true };
  const mount: WindowsProjectionMount = { sourceDirectory: 'C:\\source', readOnly: true };
  const limits: WindowsProjectionLimits = { maxEntries: 10000, maxBytes: 512 * 1024 ** 2, maxFileBytes: 128 * 1024 ** 2, maxDepth: 64 };
  const tool: WindowsProjectionToolFile = { sourcePath: 'C:\\runtime\\node.exe', relativePath: 'node.exe', expectedSha256: 'a'.repeat(64) };
  const directory: WindowsProjectionToolDirectory = { sourcePath: 'C:\\runtime\\empty', relativePath: 'empty', expectedEntriesSha256: 'd'.repeat(64) };
  const project: WindowsIsolationProject = { protocol, type: 'project', requestId, mounts: [mount], deniedRoots: [], toolFiles: [tool], toolDirectories: [directory], limits };
  const mapping: WindowsProjectionMapping = { ...mount, projectionDirectory: 'C:\\projection\\primary' };
  const file: WindowsProjectionFile = { relativePath: 'primary\\input.txt', bytes: 1, sha256: 'b'.repeat(64),
    sourceIdentity: '00000001:0000000000000001', projectionIdentity: '00000001:0000000000000002' };
  const snapshot: WindowsProjectionSnapshot = { projectionDirectory: 'C:\\projection', mounts: [mapping], directories: ['primary'], files: [file], totalBytes: 1, sha256: 'c'.repeat(64) };
  const projected: WindowsIsolationProjected = { protocol, type: 'projected', requestId, snapshot };
  for (const [name, sample] of Object.entries({ WindowsIsolationOpen: opening, WindowsIsolationRun: run, WindowsIsolationCancel: cancel,
    WindowsIsolationReady: ready, WindowsIsolationResult: result, WindowsIsolationProject: project, WindowsIsolationProjected: projected,
    WindowsProjectionMount: mount, WindowsProjectionToolFile: tool, WindowsProjectionToolDirectory: directory, WindowsProjectionLimits: limits, WindowsProjectionMapping: mapping,
    WindowsProjectionFile: file, WindowsProjectionSnapshot: snapshot })) {
    assert.deepEqual(Object.keys(schema.$defs[name].properties).sort(), Object.keys(sample).sort());
    assert.deepEqual([...schema.$defs[name].required].sort(), Object.keys(sample).sort());
    assert.equal(schema.$defs[name].additionalProperties, false);
  }
  assert.equal(schema.$id, protocol); assert.equal(schema.$defs.protocol.const, protocol);
  assert.equal(schema.$defs.maxActiveProcesses.maximum, 32);
  assert.equal(schema.$defs.WindowsIsolationRun.properties.maxOutputBytes.maximum, WINDOWS_ISOLATION_OUTPUT_MAX_BYTES);
  assert.equal(WINDOWS_ISOLATION_REQUEST_MAX_BYTES, 8 * 1024 * 1024);
});

test('stateful isolation protocol has separate version, monotonic command receipts and an explicit close frame', () => {
  const schema = JSON.parse(fs.readFileSync(new URL('../../schemas/windows-isolation-turn.schema.json', import.meta.url), 'utf8'));
  const host = JSON.parse(fs.readFileSync(new URL('../../schemas/windows-isolation.schema.json', import.meta.url), 'utf8'));
  for (const name of ['WindowsIsolationProject', 'WindowsProjectionToolDirectory', 'WindowsProjectionSnapshot']) assert.deepEqual(schema.$defs[name], host.$defs[name]);
  const protocol = WINDOWS_ISOLATION_TURN_PROTOCOL, requestId = 'a'.repeat(32);
  const run: WindowsIsolationTurnRun = { protocol, type: 'run', requestId, sequence: 1, executable: 'C:\\projection\\bin\\node.exe',
    arguments: [], workingDirectory: 'C:\\projection\\primary', environment: {}, timeoutMs: 1000, maxOutputBytes: 1024 };
  const result: WindowsIsolationTurnCommandResult = { protocol, type: 'command_result', requestId, sequence: 1,
    exitCode: 0, stdout: '中文', stderr: '', cleanupConfirmed: true };
  const close: WindowsIsolationTurnClose = { protocol, type: 'close', requestId };
  const reviewed: WindowsIsolationTurnReviewed = { protocol, type: 'reviewed', requestId, reviewSha256: 'b'.repeat(64) };
  for (const [name, sample] of Object.entries({ WindowsIsolationRun: run, WindowsIsolationTurnCommandResult: result,
    WindowsIsolationTurnClose: close, WindowsIsolationTurnReviewed: reviewed })) {
    assert.deepEqual(Object.keys(schema.$defs[name].properties).sort(), Object.keys(sample).sort());
    assert.deepEqual([...schema.$defs[name].required].sort(), Object.keys(sample).sort());
    assert.equal(schema.$defs[name].additionalProperties, false);
  }
  assert.notEqual(protocol, WINDOWS_ISOLATION_PROTOCOL);
  assert.equal(schema.$id, protocol); assert.equal(schema.$defs.protocol.const, protocol);
  assert.equal(schema.$defs.WindowsIsolationRun.properties.sequence.maximum, 256);
  assert.equal(schema.$defs.WindowsIsolationTurnCommandResult.properties.cleanupConfirmed.const, true);
  const closeWithReview: WindowsIsolationTurnClose = { ...close, type: 'close_with_review' };
  assert.deepEqual(schema.$defs.WindowsIsolationTurnClose.properties.type.enum, [close.type, closeWithReview.type]);
});
