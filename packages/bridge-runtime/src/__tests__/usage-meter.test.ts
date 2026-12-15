import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { UsageMeter } from '../usage-meter.js';

function tempHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cti-usage-meter-'));
}

describe('UsageMeter', () => {
  it('prefers provider-reported cost and persists atomically', () => {
    const home = tempHome();
    const meter = new UsageMeter({
      ctiHome: home,
      prices: [{ provider: 'coordinator', model: 'm', inputRateUsdPer1M: 1, outputRateUsdPer1M: 2 }],
      now: () => new Date('2026-09-25T00:00:00.000Z'),
    });
    const record = meter.record({
      callId: 'call-1', turnId: 'turn-1', operation: 'router', provider: 'coordinator', model: 'm',
      inputTokens: 100, outputTokens: 50, reportedCostUsd: 0.004, latencyMs: 80,
      routeDecision: 'task',
    });
    assert.equal(record.costSource, 'provider_reported');
    assert.equal(record.reportedCostUsd, 0.004);
    assert.equal(record.calculatedCostUsd, 0.0002);
    assert.equal(record.totalTokens, 150);
    const persisted = JSON.parse(fs.readFileSync(meter.filePath, 'utf8')) as { records: unknown[] };
    assert.equal(persisted.records.length, 1);
    assert.equal(new UsageMeter({ ctiHome: home }).getRecords().length, 1);
  });

  it('calculates price-table cost and keeps unknown cost as null', () => {
    const home = tempHome();
    const meter = new UsageMeter({
      ctiHome: home,
      prices: [{ provider: 'coordinator', model: 'm', inputRateUsdPer1M: 1, outputRateUsdPer1M: 3 }],
    });
    const priced = meter.record({ operation: 'chat', provider: 'coordinator', model: 'm', inputTokens: 1_000_000, outputTokens: 2_000_000 });
    assert.equal(priced.costSource, 'price_table');
    assert.equal(priced.calculatedCostUsd, 7);
    const unknown = meter.record({ operation: 'chat', provider: 'primary', model: 'unknown', inputTokens: 10 });
    assert.equal(unknown.costSource, 'unknown');
    assert.equal(unknown.reportedCostUsd, null);
    assert.equal(unknown.calculatedCostUsd, null);
  });

  it('summarizes token, cost, status, provider and latency metrics', () => {
    const home = tempHome();
    const meter = new UsageMeter({ ctiHome: home, now: () => new Date('2026-09-25T00:00:00.000Z') });
    meter.record({ operation: 'a', provider: 'coordinator', model: 'm', inputTokens: 2, outputTokens: 3, latencyMs: 100, reportedCostUsd: 0.1 });
    meter.record({ operation: 'b', provider: 'coordinator', model: 'm', inputTokens: 4, status: 'timeout', latencyMs: 300, fallbackReason: 'timeout' });
    const summary = meter.summary();
    assert.equal(summary.calls, 2);
    assert.equal(summary.succeededCalls, 1);
    assert.equal(summary.failedCalls, 1);
    assert.equal(summary.totalTokens, 9);
    assert.equal(summary.knownCostCalls, 1);
    assert.equal(summary.unknownCostCalls, 1);
    assert.equal(summary.p50LatencyMs, 100);
    assert.equal(summary.p95LatencyMs, 300);
    assert.equal(summary.byProvider.coordinator?.calls, 2);
  });

  it('bounds retained records', () => {
    const meter = new UsageMeter({ ctiHome: tempHome(), maxRecords: 2 });
    meter.record({ operation: 'a', provider: 'x', model: 'm' });
    meter.record({ operation: 'b', provider: 'x', model: 'm' });
    meter.record({ operation: 'c', provider: 'x', model: 'm' });
    assert.deepEqual(meter.getRecords().map((record) => record.operation), ['b', 'c']);
  });

  it('keeps the display window separate from full retained-record aggregates', () => {
    const home = tempHome();
    try {
      const meter = new UsageMeter({ ctiHome: home, maxRecords: 250 });
      for (let i = 0; i < 205; i++) meter.record({
        callId: String(i), timestamp: new Date(Date.UTC(2026, 10, 18, 0, 0, i)),
        operation: 'chat', provider: '__proto__', model: 'm', inputTokens: i === 0 ? null : 1,
        outputTokens: 2, reportedCostUsd: 0.01,
      });
      const snapshot = new UsageMeter({ ctiHome: home, maxRecords: 250 }).snapshot();
      assert.equal(snapshot.status, undefined);
      assert.equal(snapshot.records.length, 200);
      assert.equal(snapshot.records[0].callId, '204');
      assert.equal(snapshot.window.retainedRecords, 205);
      assert.equal(snapshot.window.recordsTruncated, true);
      assert.equal(snapshot.summary?.calls, 205);
      assert.equal(snapshot.summary?.unknownInputTokenCalls, 1);
      assert.equal(snapshot.summary?.byProvider.__proto__.calls, 205);
      assert.equal(snapshot.summary?.byModel?.m.calls, 205);
      assert.equal(snapshot.summary?.byDate?.['2026-11-18'].calls, 205);
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });

  it('keeps damaged ledger bytes intact and reports unavailable instead of an empty success', () => {
    const home = tempHome();
    try {
      const file = path.join(home, 'runtime', 'model-usage.json');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      for (const damaged of ['{broken', JSON.stringify({ protocol: 'wrong', records: [] })]) {
        fs.writeFileSync(file, damaged, 'utf8');
        const meter = new UsageMeter({ ctiHome: home });
        assert.equal(meter.snapshot().status, 'unavailable');
        assert.equal(meter.snapshot().summary, null);
        meter.record({ operation: 'chat', provider: 'p', model: 'm' });
        assert.equal(fs.readFileSync(file, 'utf8'), damaged);
        assert.equal(meter.snapshot().status, 'unavailable');
      }
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });

  it('the real CLI projects the selected runtime ledger and reports corruption without exposing paths', () => {
    const home = tempHome();
    try {
      const meter = new UsageMeter({ ctiHome: home });
      meter.record({ operation: 'chat', provider: 'external_api', model: '自定义模型', inputTokens: 3 });
      const read = () => JSON.parse(execFileSync(process.execPath, [
        '--import', import.meta.resolve('tsx'), fileURLToPath(new URL('../usage-control-cli.ts', import.meta.url)), 'snapshot', '--json',
      ], { env: { ...process.env, CTI_HOME: home }, encoding: 'utf8', timeout: 10000, windowsHide: true }));
      const snapshot = read();
      assert.equal(snapshot.protocol, 'cti-model-usage-snapshot/v1');
      assert.equal(snapshot.records[0].model, '自定义模型');
      assert.equal(snapshot.summary.totalInputTokens, 3);
      fs.writeFileSync(meter.filePath, '{broken', 'utf8');
      const failed = read();
      assert.equal(failed.status, 'unavailable');
      assert.equal(failed.summary, null);
      assert.equal(JSON.stringify(failed).includes(home), false);
      assert.equal(fs.readFileSync(meter.filePath, 'utf8'), '{broken');
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
});
