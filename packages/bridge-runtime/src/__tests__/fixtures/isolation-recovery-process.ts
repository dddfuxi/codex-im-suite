import fs from 'node:fs';
import path from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { RuntimeTurnStorage } from '../../turn-storage.js';
import { withWindowsIsolationTurn } from '../../windows-isolation-turn.js';

async function run() {
  const fixture = JSON.parse(process.env.CTI_TEST_ISOLATION_CRASH!);
  const storage = new RuntimeTurnStorage({ scratchRoot: path.join(fixture.root, 'scratch'),
    uploadRoot: path.join(fixture.root, 'uploads'), artifactRoot: path.join(fixture.root, 'artifacts') });
  const lease = storage.createWindowsIsolationLease({ sessionId: 'crash-session', turnId: 'crash-turn', workspacePlan: fixture.plan });
  const originalSpawn = childProcess.spawn;
  const checkpoint = () => {
    fs.writeFileSync(fixture.marker, lease.requestId, 'utf8');
    // Pause the real Runtime after the selected durable boundary; the parent
    // terminates this specific fixture while its normal finally is in progress.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
    throw new Error('fixture owner was not terminated');
  };
  childProcess.spawn = ((...args: Parameters<typeof originalSpawn>) => {
    const reclaim = Array.isArray(args[1]) && args[1].includes('--reclaim-turn-projection');
    if (reclaim && fixture.mode === 'before') checkpoint();
    const child = originalSpawn(...args);
    if (reclaim && fixture.mode === 'after') child.once('close', code => { if (code === 0) checkpoint(); });
    if (Array.isArray(args[1]) && args[1].includes('--turn-session') && fixture.mode === 'after-native-review') {
      child.once('close', code => { if (code === 0) checkpoint(); });
    }
    return child;
  }) as typeof originalSpawn;
  syncBuiltinESMExports();
  if (fixture.mode === 'during-preparation') fs.writeFileSync(fixture.marker, lease.requestId, 'utf8');
  await withWindowsIsolationTurn({ ...fixture, lease, operation: async turn => {
    if (fixture.mode === 'during-preparation') throw new Error('the interrupted copy unexpectedly reached dispatch');
    if (fixture.mode === 'before-dispatch') checkpoint();
    if (fixture.mode === 'during-dispatch') {
      const first = await turn.run({ executableRelativePath: 'node.exe', arguments: ['-e',
        "require('node:fs').writeFileSync('first-command.txt','already-completed')"], timeoutMs: 5000 });
      if (first.exitCode !== 0) throw new Error('fixture first command failed');
      const running = turn.run({ executableRelativePath: 'node.exe', arguments: ['-e',
        "const fs=require('node:fs');fs.writeFileSync('running-pid.txt',String(process.pid));setTimeout(()=>fs.writeFileSync('late.txt','late'),20000)"], timeoutMs: 25000 });
      void running.catch(() => {});
      const marker = path.join(turn.snapshot.mounts[0].projectionDirectory, 'running-pid.txt');
      for (let i = 0; i < 160 && !fs.existsSync(marker); i++) await delay(50);
      if (!fs.existsSync(marker)) throw new Error('isolated child did not reach running checkpoint');
      checkpoint();
    }
    turn.requestWorkspaceChangeReview();
    const result = await turn.run({ executableRelativePath: 'node.exe', arguments: ['-e',
      "require('node:fs').writeFileSync('crash-proof.txt','copy-only')"], timeoutMs: 5000 });
    if (result.exitCode !== 0) throw new Error('fixture command failed');
    if (fixture.mode === 'after-dispatch') checkpoint();
  } });
}

void run().catch(error => { console.error(error); process.exitCode = 1; });
