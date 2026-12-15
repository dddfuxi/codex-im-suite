import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const scripts = path.resolve(import.meta.dirname, '..');
const digest = value => createHash('sha256').update(value).digest('hex');
async function put(root, name, bytes) {
  const file = path.join(root, name);
  await mkdir(path.dirname(file), {recursive:true});
  await writeFile(file, bytes);
}

const baseline = [
  'const unrelated = "保留🖥️";',
  'async function handleMessage(adapter, msg, internalDispatch) {',
  '  const actor = msg;',
  '  return actor;',
  '}',
  'async function handleCommand(adapter, msg, text4) {}',
  'async function main() {',
  '  const enabled = true;',
  '}',
  'var isEntryPoint = (() => { return false; })();',
].join('\n');
const edits = [
  { kind:'module', anchor:'async function main() {', position:'before', text:'function dispatch() { return "私聊📱"; }\n' },
  { kind:'core-observer', anchor:'  const actor = msg;', position:'after', text:'\n  dispatch(actor);' },
  { kind:'main-wiring', anchor:'  const enabled = true;', position:'before', text:'  dispatch();\n' },
];

async function stageDesktop(root, runtime, stage) {
  // The only substitution is in this disposable copy: no production path override.
  const name = 'prepare-live-desktop-dispatch.mjs';
  const original = await readFile(path.join(scripts,name),'utf8');
  const copied = original.replace(/^const approvedBefore = '[^']+';/m, "const approvedBefore = '"+digest(baseline)+"';")
    .replace(/^const installed = .*;$/m, () => 'const installed = '+JSON.stringify(path.join(runtime,'dist/daemon.mjs'))+';');
  assert.ok(!copied.includes('homedir()') && copied.includes(digest(baseline)));
  await put(root,'scripts/'+name,copied);
  await mkdir(path.dirname(stage), {recursive:true});
  const {prepareDesktopDispatchStage: prepare} = await import(pathToFileURL(path.join(root,'scripts',name)));
  const bad = patch => prepare({stage,edits:[{...edits[0],...patch},...edits.slice(1)]});
  assert.throws(() => bad({anchor:'async function'}), /ambiguous/);
  assert.throws(() => bad({anchor:'const unrelated'}), /outside/);
  assert.throws(() => bad({position:'replace'}), /insertions/);
  assert.throws(() => prepare({stage,edits:[...edits,edits[1]]}), /unique/);
  assert.throws(() => prepare({stage:path.join(root,'wrong'),edits}), /suite tmp/);
  assert.throws(() => bad({text:'function syntaxError( {'}), /syntax/);
  const built = prepare({stage,edits});
  assert.throws(() => prepare({stage,edits}), /EEXIST/);
  const after = await readFile(built.candidate,'utf8');
  assert.equal(built.after,digest(after));
  assert.ok(after.includes('保留🖥️') && after.includes('私聊📱'));
  return after;
}

for (const [deployment,mode] of [
  ['execution-recovery','ExecutionRecovery'], ['desktop-dispatch','DesktopDispatch'], ['sdk-card','SdkCard'],
])
test(deployment+' deployment verifies bytes offline, enforces stopped state, and preserves newer ledgers on rollback',
  { skip: process.platform !== 'win32', timeout: 60_000 }, async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cti-execution-release-'));
    t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    const profile = path.join(root, 'user');
    const runtime = path.join(profile,'.codex/skills/claude-to-im');
    const state = path.join(profile,'.claude-to-im');
    const stage = path.join(root,'tmp/fixture');
    const desktop = deployment === 'desktop-dispatch';
    const protectDispatch = desktop || deployment === 'sdk-card';
    const before = desktop ? baseline : 'console.log("before");';
    await put(runtime,'dist/daemon.mjs',before);
    const after = desktop ? await stageDesktop(root,runtime,stage) : 'console.log("after");';
    const entry = 'sync-live-'+deployment+'.ps1';
    for (const name of ['sync-live-skill.ps1','live-reviewed-deployment.ps1','live-reviewed-daemon-transition.ps1','shared.ps1',entry]) {
      let text = await readFile(path.join(scripts,name),'utf8');
      if(name===entry) {
        // Test-only user root and pinned fixtures; no test path or bypass in production.
        text = text.replace("$profileDir = [Environment]::GetFolderPath('UserProfile')",'$profileDir = $env:CTI_FIXTURE_PROFILE')
          .replace(/^\$approvedBefore = '[^']+'/m,"$approvedBefore = '"+digest(before)+"'")
          .replace(/^\$approvedAfter = '[^']+'/m,"$approvedAfter = '"+digest(after)+"'");
        assert.ok(text.includes('$profileDir = $env:CTI_FIXTURE_PROFILE') && text.includes(digest(before)) && text.includes(digest(after)));
        assert.ok(!text.includes('GetFolderPath('));
      }
      await put(root,'scripts/'+name,text);
    }
    if (!desktop) await put(stage,'candidate/dist/daemon.mjs',after);
    await put(profile,'.codex/skills/claude-to-im-core/.suite-release.json','core');
    for(const entry of ['.suite-release.json','dist/scheduled-task-cli.mjs','dist/mcp-credential-maintenance-host.mjs',
      'scripts/daemon.ps1','scripts/workflow-drain.ps1','scripts/supervisor-windows.ps1']) await put(runtime,entry,entry);
    for (const entry of ['data/permissions.json','config.env','data/messages/chat.json','data/sessions.json',
      'data/bindings.json','data/scheduled-tasks/tasks/task01.json','data/scheduled-tasks/runs/task01/run.json']) await put(state,entry,'fixture');
    await put(state,'runtime/workflow-runs.json',JSON.stringify({ protocol:'workflow-runtime/v1', runs:[] }));
    await put(state,'data/scheduled-tasks/states/task01.json',JSON.stringify({taskId:'task01',version:1}));
    if (protectDispatch) {
      await put(state,'feishu-desktop-dispatch.json','opt-in');
      await put(state,'feishu-desktop-dispatch/state.json','prior-receipt');
    }
    await put(root,'exercise.ps1',String.raw`
$ErrorActionPreference = 'Stop'
$OutputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::InputEncoding = $OutputEncoding
[Console]::OutputEncoding = $OutputEncoding
$state = $env:CTI_HOME
$runtime = Join-Path $env:CTI_FIXTURE_PROFILE '.codex/skills/claude-to-im'
$target = Join-Path $runtime 'dist/daemon.mjs'
$initial = Get-Content -LiteralPath $target -Raw -Encoding UTF8
$stage = Join-Path $PSScriptRoot 'tmp/fixture'
$candidate = Join-Path $stage 'candidate/dist/daemon.mjs'
$approved = Get-Content -LiteralPath $candidate -Raw -Encoding UTF8
$sync = Join-Path $PSScriptRoot 'scripts/sync-live-skill.ps1'
$control = @{ExecutionRecoveryOnly=$true;ExecutionRecoveryStage=$stage}
# The shared process checks still read the fixture PIDs. Never enumerate actual services or processes.
function Get-CimInstance { param($ClassName,$Filter,$ErrorAction) if ($env:CTI_FIXTURE_ACTIVE_SERVICE -eq '1' -and $ClassName -eq 'Win32_Service') { @{State='Running'} } }
function Denied([scriptblock]$call,[string]$reason) {
    try { & $call | Out-Null } catch { if ($_.Exception.Message -notmatch $reason) { throw }; return }
    throw ('expected block: '+$reason)
}
function Check-Target([string]$expected) { if ([IO.File]::ReadAllText($target) -cne $expected) { throw 'wrong target bytes' } }
$pidFile = Join-Path $state 'runtime/bridge.pid'
[IO.File]::WriteAllText($pidFile, [string]$PID)
Denied { & $sync @control -ExecutionRecoveryAction Prepare -ControlPanelOnly } 'no other deployment mode'
if ($control.ContainsKey('SdkCardOnly')) {
    Denied { & $sync @control -ExecutionRecoveryAction Prepare -DesktopDispatchOnly } 'no other deployment mode'
    Denied { & $sync -SdkCardStage $stage -DesktopDispatchOnly } 'no other deployment mode'
}
[IO.File]::WriteAllText($candidate, 'unapproved')
Denied { & $sync @control -ExecutionRecoveryAction Prepare } 'not the reviewed'
[IO.File]::WriteAllText($candidate, $approved)
$scopePath = Join-Path $stage 'desktop-dispatch-scope.json'
if (Test-Path -LiteralPath $scopePath) {
    $otherMode = @{ ('Execution'+'RecoveryOnly') = $false }
    Denied { & $sync @control @otherMode -ExecutionRecoveryAction Prepare } 'no other deployment mode'
    $scope = [IO.File]::ReadAllText($scopePath)
    $invalid = $scope | ConvertFrom-Json -AsHashtable
    $invalid.edits[0].kind = 'main-wiring'
    [IO.File]::WriteAllText($scopePath, ($invalid | ConvertTo-Json -Depth 5))
    Denied { & $sync @control -ExecutionRecoveryAction Prepare } 'outside the reviewed'
    $invalid = $scope | ConvertFrom-Json -AsHashtable
    $invalid.edits[0].sha256 = '0' * 64
    [IO.File]::WriteAllText($scopePath, ($invalid | ConvertTo-Json -Depth 5))
    Denied { & $sync @control -ExecutionRecoveryAction Prepare } 'insertion hash changed'
    [IO.File]::WriteAllText($scopePath, $scope)
    Denied { & $sync @control -ExecutionRecoveryAction Prepare -ControlPanelOnly:$false } 'no other deployment mode'
}
$p = & $sync @control -ExecutionRecoveryAction Prepare
if ($p.fixedTargets -ne 1 -or $p.planHash -notmatch '^[a-f0-9]{64}$') { throw 'no plan' }
Denied { & $sync @control -ExecutionRecoveryAction Apply -ExpectedExecutionRecoveryPlanHash ('4' * 64) } 'plan hash'
$control.ExpectedExecutionRecoveryPlanHash = $p.planHash
if (Test-Path -LiteralPath $scopePath) {
    [IO.File]::WriteAllText($scopePath,$scope+' ')
    Denied { & $sync @control -ExecutionRecoveryAction Check } 'scope changed'
    [IO.File]::WriteAllText($scopePath,$scope)
}
& $sync @control -ExecutionRecoveryAction Check | Out-Null
$backup = Join-Path $stage 'before/dist/daemon.mjs'
if ([IO.File]::ReadAllText($backup) -cne $initial) { throw 'backup is not the reviewed preimage' }
[IO.File]::WriteAllText($backup,'untrusted-backup')
Denied { & $sync @control -ExecutionRecoveryAction Apply } 'candidate or backup changed'
[IO.File]::WriteAllText($backup,$initial)
Denied { & $sync @control -ExecutionRecoveryAction Apply } 'PID is live'
[IO.File]::Delete($pidFile)
$env:CTI_FIXTURE_ACTIVE_SERVICE='1'
Denied { & $sync @control -ExecutionRecoveryAction Apply } 'Windows service is not stopped'
$env:CTI_FIXTURE_ACTIVE_SERVICE='0'
$workflow = Join-Path $state 'runtime/workflow-runs.json'
[IO.File]::WriteAllText($workflow,'{"protocol":"workflow-runtime/v1","runs":[{"status":"running"}]}')
Denied { & $sync @control -ExecutionRecoveryAction Apply } 'Workflow execution is still active'
[IO.File]::WriteAllText($workflow,'{"protocol":"workflow-runtime/v1","runs":[]}')
$task = Join-Path $state 'data/scheduled-tasks/states/task01.json'
[IO.File]::WriteAllText($task,'{"taskId":"task01","version":1,"runningRunId":"run01"}')
Denied { & $sync @control -ExecutionRecoveryAction Apply } 'scheduled task is active'
[IO.File]::WriteAllText($task,'{"taskId":"task01","version":2}')
[IO.File]::WriteAllText($target,'drift')
Denied { & $sync @control -ExecutionRecoveryAction Apply } 'not the expected reviewed'
[IO.File]::WriteAllText($target,$initial)
[IO.File]::WriteAllText($candidate,'drift')
Denied { & $sync @control -ExecutionRecoveryAction Apply } 'candidate or backup changed'
[IO.File]::WriteAllText($candidate,$approved)
$config = Join-Path $state 'config.env'
[IO.File]::WriteAllText($config,'drift')
Denied { & $sync @control -ExecutionRecoveryAction Apply } 'Protected bytes changed'
[IO.File]::WriteAllText($config,'fixture')
Check-Target $initial
# A post-write guard failure restores the preimage and does not fabricate a receipt.
$newSource = Join-Path $runtime 'src/newer.ts'
[IO.Directory]::CreateDirectory((Split-Path $newSource -Parent)) | Out-Null
[IO.File]::WriteAllText($newSource,'newer')
[IO.File]::SetLastWriteTimeUtc($newSource, [DateTime]::UtcNow.AddDays(1))
Denied { & $sync @control -ExecutionRecoveryAction Apply } 'Supervisor would rebuild'
Check-Target $initial
[IO.File]::Delete($newSource)
& $sync @control -ExecutionRecoveryAction Apply | Out-Null
Check-Target $approved
[IO.File]::WriteAllText($pidFile,[string]$PID)
[IO.File]::WriteAllText($workflow,'{"protocol":"workflow-runtime/v1","runs":[{"status":"succeeded"}]}')
[IO.File]::WriteAllText($task,'{"taskId":"task01","version":7}')
[IO.File]::WriteAllText((Join-Path $state 'data/messages/chat.json'),'new-chat')
if (Test-Path -LiteralPath (Join-Path $state 'feishu-desktop-dispatch.json')) {
    [IO.File]::WriteAllText((Join-Path $state 'feishu-desktop-dispatch/state.json'),'new-receipt')
}
& $sync @control -ExecutionRecoveryAction Verify | Out-Null
Denied { & $sync @control -ExecutionRecoveryAction Rollback } 'PID is live'
[IO.File]::Delete($pidFile)
& $sync @control -ExecutionRecoveryAction Rollback | Out-Null
& $sync @control -ExecutionRecoveryAction Verify | Out-Null
Check-Target $initial
Write-Output 'execution-deployment-fixture-ok'
`.replaceAll('ExecutionRecovery',mode));
    const check = spawnSync('pwsh.exe',['-NoProfile','-NonInteractive','-File',path.join(root,'exercise.ps1')],{
      encoding:'utf8',windowsHide:true,timeout:55_000,cwd:root,
      env:{...process.env, CTI_FIXTURE_PROFILE:profile, CTI_HOME:state},
    });
    assert.equal(check.status,0,check.stderr||check.error?.message);
    assert.match(check.stdout,/execution-deployment-fixture-ok/);
    assert.equal(await readFile(path.join(runtime,'dist/daemon.mjs'),'utf8'),before);
    assert.equal(await readFile(path.join(state,'data/messages/chat.json'),'utf8'),'new-chat');
    if (protectDispatch) {
      assert.equal(await readFile(path.join(state,'feishu-desktop-dispatch/state.json'),'utf8'),'new-receipt');
      assert.equal(await readFile(path.join(state,'feishu-desktop-dispatch.json'),'utf8'),'opt-in');
    }
    const plan = JSON.parse(await readFile(path.join(stage,'plan.json'),'utf8'));
    assert.equal(plan.schema, 'cti-'+deployment+'-deploy/v1');
    assert.equal(plan.target, 'dist/daemon.mjs');
    assert.equal(plan.before, digest(before));
    assert.equal(plan.after, digest(after));
    assert.equal(await readFile(path.join(stage,'before/dist/daemon.mjs'),'utf8'),before);
    assert.equal(JSON.parse(await readFile(path.join(state,'data/scheduled-tasks/states/task01.json'),'utf8')).version,7);
    for (const action of ['deployment','rollback']) {
      const receipt = JSON.parse(await readFile(path.join(stage,deployment+'-'+action+'-receipt.json'),'utf8'));
      assert.equal(receipt.schema,'cti-'+deployment+'-receipt/v1');
      assert.deepEqual(receipt.stoppedBefore,receipt.stoppedAfter);
      if (protectDispatch) {
        assert.equal(receipt.stoppedBefore['feishu-desktop-dispatch.json'],digest('opt-in'));
        const row = 'state.json:'+digest(action==='deployment'?'prior-receipt':'new-receipt').toUpperCase();
        assert.equal(receipt.stoppedBefore['feishu-desktop-dispatch'],'1:'+digest(row));
      }
      assert.equal(receipt.installed,digest(action==='deployment'?after:before));
    }
  });
