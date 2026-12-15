import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const sha = value => value === null ? null : createHash('sha256').update(value).digest('hex');
const daemon = 'dist/daemon.mjs';
const panel = 'dist/control-panel/';
const index = panel+'wwwroot/index.html';
const previous = panel+'wwwroot/assets/index-previous.js';
const replacement = panel+'wwwroot/assets/index-next.js';
const cli = 'desktop-cli/2.0.1/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe';
const rows = [[daemon,'daemon-0','daemon-1'],[index,'old-index','new-index'],[previous,'old-js',null],
  [replacement,null,'new-js'], [cli,null,'cli-bytes']];
const manifest = {schema:'suite-update/v1',version:'2.0.1',channel:'preview',notes:'测试升级',
  files:rows.map(([path,before,after]) => ({path,before:sha(before),after:sha(after)}))};

async function put(root,relative,content) {
  const file = path.join(root,relative);
  await mkdir(path.dirname(file),{recursive:true});
  await writeFile(file,content);
}

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(),'suite-update-engine-'));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:100}));
  for (const file of ['live-reviewed-deployment.ps1','suite-update-engine.ps1']) {
    await copyFile(path.resolve(import.meta.dirname,'..',file),path.join(root,file));
  }
  for (const [name,old,next] of rows) {
    if (old) await put(root,'install/'+name,old);
    if (next) await put(root,'package/payload/'+name,next);
  }
  await put(root,'package/manifest.json',JSON.stringify(manifest));
  await put(root,'install/config.env','preserve');
  await put(root,'install/dist/control-panel/CodexImSuiteControlPanel.exe.WebView2/profile','preserve');
  await put(root,'install/runtime/messages.json','preserve');
  const execute = async (body,caller='suite-update.ps1') => {
    await put(root,caller,String.raw`
$ErrorActionPreference = 'Stop'
$utf8 = [Text.UTF8Encoding]::new($false,$true)
$OutputEncoding = $utf8
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8
$engine = Join-Path $PSScriptRoot 'suite-update-engine.ps1'
$install = Join-Path $PSScriptRoot 'install'
$pkg = Join-Path $PSScriptRoot 'package'
$backup = Join-Path $PSScriptRoot 'history'
$manifest = Join-Path $pkg 'manifest.json'
$target = Join-Path $install 'dist/daemon.mjs'
$index = Join-Path $install 'dist/control-panel/wwwroot/index.html'
$original = [IO.File]::ReadAllText($manifest)
$control = @{ InstallRoot=$install; PackageRoot=$pkg; BackupRoot=$backup; ExpectedManifestHash=(Get-FileHash $manifest).Hash.ToLowerInvariant() }
function Run([string]$Op) { & $engine -Action $Op @control }
function Reject([scriptblock]$Operation,[string]$Pattern) {
    try { & $Operation | Out-Null }
    catch { if ($_.Exception.Message -notmatch $Pattern) { throw }; return }
    throw ('Expected update rejection: ' + $Pattern)
}
function Exact([string]$Path,[string]$Value) {
    if ([IO.File]::ReadAllText($Path) -cne $Value) { throw ('Wrong bytes at ' + $Path) }
}
`+body+"\nWrite-Output 'engine-ok'\n");
    const result = spawnSync('pwsh.exe',['-NoProfile','-NonInteractive','-File',path.join(root,caller)],{
      cwd:root,windowsHide:true,encoding:'utf8',timeout:100000,
    });
    assert.equal(result.status,0,result.stderr || result.error?.message);
    assert.match(result.stdout,/engine-ok/);
  };
  return {root,execute};
}

const options = {skip:process.platform !== 'win32',timeout:110000};
test('3.4 pinned changes reject wrong versions, incomplete images, unknown scripts and either hash drift',options,async t=>{
  const {execute}=await fixture(t);
  await execute(String.raw`
$fleet = (& $engine -CliPolicy).fleet
$release = $original | ConvertFrom-Json -AsHashtable
$daemon = $release.files[0]
function Refuse([string]$reason) {
    [IO.File]::WriteAllText($manifest, ($release | ConvertTo-Json -Depth 6 -Compress))
    $control.ExpectedManifestHash = (Get-FileHash $manifest).Hash.ToLowerInvariant()
    Reject { Run Check } $reason
    Reject { Run Apply } $reason
}
foreach ($name in @('scripts/supervisor-windows.ps1','dist/speech-control-cli.mjs')) {
    $pin = $fleet.pins[$name]
    $release.files = @($daemon, @{path=$name;before=$pin.before;after=$pin.after})
    $release.version = '3.4.1'
    Refuse 'prohibited update path'
    $release.version = '3.4.0'
    Refuse 'complete control panel'
    $release.files[1].before = '0'*64
    Refuse 'pinned fleet component'
    $release.files[1].before = $pin.before
    $release.files[1].after = '1'*64
    Refuse 'pinned fleet component'
    $release.files[1].after = $null
    Refuse 'pinned fleet component'
}
$release.files[1].path = 'scripts/daemon.ps1'
Refuse 'prohibited update path'
if (Test-Path -LiteralPath $backup) { throw 'Refused change created a backup' }
`);
});

test('3.1 rejects an exe alone, a missing helper, repinned content, mixed versions or a drifted CLI preimage before staging',options,async t=>{
  const {execute}=await fixture(t);
  await execute(String.raw`
$policy = & $engine -CliPolicy
$release = $original | ConvertFrom-Json -AsHashtable
$release.version = '3.1.0'
$daemon = $release.files[0]
$pins = @(foreach ($file in $policy.pins.Keys) {
    @{path=$file;before=$null;after=$policy.pins[$file]}
})
function InvalidCli([object[]]$Rows, [string]$ErrorPattern) {
    $release.files = @($daemon) + $Rows
    [IO.File]::WriteAllText($manifest, ($release | ConvertTo-Json -Depth 6 -Compress))
    $control.ExpectedManifestHash = (Get-FileHash $manifest).Hash.ToLowerInvariant()
    Reject { Run Check } $ErrorPattern
    Reject { Run Apply } $ErrorPattern
}
InvalidCli @($pins | Where-Object path -CEQ $policy.entrypoint) 'partial desktop CLI'
InvalidCli @($pins | Where-Object path -CNotLike '*/codex-code-mode-host.exe') 'partial desktop CLI'
$entry = $pins | Where-Object path -CEQ $policy.entrypoint
$entry.before = '0'*64
InvalidCli $pins 'pinned desktop CLI'
$entry.before = $entry.after
$runner = $pins | Where-Object path -CLike '*/codex-command-runner.exe'
$runner.after = '1'*64
InvalidCli $pins 'pinned desktop CLI'
$runner.after = $policy.pins[$runner.path]
$runner.path = $runner.path.Replace('0.177.4','0.177.5')
InvalidCli $pins 'prohibited update path'
if (Test-Path -LiteralPath $backup) { throw 'Invalid CLI created a backup' }
Exact $target 'daemon-0'
`);
});

test('engine restores a failed install, updates mixed files, verifies offline, rolls back and reinstalls the same reviewed version',options,async t=>{
  const {root,execute} = await fixture(t);
  await execute(String.raw`
Run Check
if (Test-Path -LiteralPath $backup) { throw 'Check wrote the backup root' }
# Read is allowed, but Windows denies the second atomic replacement.
$locked = [IO.File]::Open($index, 'Open','Read','Read')
try { Reject { Run Apply } 'replace|used by another|process|access|拒绝|文件|进程' }
finally { $locked.Dispose() }
Exact $target 'daemon-0'
Exact $index 'old-index'
Run Check
Run Apply
Exact $target 'daemon-1'
Exact $index 'new-index'
Run Verify
Reject { Run Apply } 'already installed'
$slot = Join-Path $backup 'attempt-000002'
$preimage = Join-Path $slot 'before/dist/daemon.mjs'
[IO.File]::WriteAllText($preimage,'changed')
Reject { Run Rollback } 'Unexpected before'
Exact $target 'daemon-1'
[IO.File]::WriteAllText($preimage,'daemon-0')
[IO.File]::WriteAllText($target,'drift')
Reject { Run Rollback } 'Unknown installation preimage'
Exact $target 'drift'
[IO.File]::WriteAllText($target,'daemon-1')
$offline = Join-Path $PSScriptRoot 'offline'
[IO.Directory]::Move($pkg,$offline)
Run Verify
Run Rollback
Run VerifyRollback
Exact $target 'daemon-0'
Exact $index 'old-index'
Exact (Join-Path $install 'dist/control-panel/wwwroot/assets/index-previous.js') 'old-js'
if (Test-Path -LiteralPath (Join-Path $install 'dist/control-panel/wwwroot/assets/index-next.js')) { throw 'Unexpected new asset after rollback' }
[IO.Directory]::Move($offline,$pkg)
Run Check
Run Apply
Run Verify
`);
  for (const [name,,after] of rows) {
    const target = path.join(root,'install',name);
    if (after) assert.equal(await readFile(target,'utf8'),after);
    else await assert.rejects(readFile(target),{code:'ENOENT'});
  }
  for (const [id,phase] of [[1,'reverted'],[2,'applied'],[2,'rolled-back'],[3,'applied']]) {
    const receipt = JSON.parse(await readFile(path.join(root,'history','attempt-00000'+id,phase+'.json'),'utf8'));
    assert.equal(receipt.phase,phase);
    assert.equal(receipt.manifestHash,sha(JSON.stringify(manifest)));
    assert.deepEqual(receipt.files,manifest.files);
  }
  for (const file of ['config.env','runtime/messages.json',panel+'CodexImSuiteControlPanel.exe.WebView2/profile']) {
    assert.equal(await readFile(path.join(root,'install',file),'utf8'),'preserve');
  }
});

test('engine rejects untrusted manifests, redirects, extra files, stale backup roots and writes by a bypass caller',options,async t=>{
  const {root,execute} = await fixture(t);
  await execute(String.raw`
Run Check
Reject { Run Apply } 'trusted local'
Reject { Run Rollback } 'trusted local'
if (Test-Path -LiteralPath $backup) { throw 'Direct operation wrote the backup root' }
`,'bypass.ps1');
  const invalid = [];
  const file = manifest.files[0];
  for (const name of ['../dist/daemon.mjs','dist/daemon.mjs:Zone.Identifier','dist/control-panel/wwwroot/assets/NUL.css',
    'dist/control-panel/wwwroot/assets/nested/x.js','dist/control-panel/wwwroot/assets/a.exe',
    'dist/control-panel/CodexImSuiteControlPanel.exe.WebView2/profile','dist/other-cli.mjs','config.env',
    'runtime/workflow-runs.json',cli.replace('2.0.1','../2.0.1'),cli.replace('codex.exe','helper.exe')]) {
    invalid.push(JSON.stringify({...manifest,files:[{...file,path:name}]}));
  }
  invalid.push(JSON.stringify({...manifest,files:[file,file]}),
    JSON.stringify({...manifest,files:[manifest.files[3],{...manifest.files[3],path:replacement.replace('next','Next')}]}),
    JSON.stringify({...manifest,files:[{...file,after:null}]}),
    JSON.stringify({...manifest,files:[{...file,before:file.before.toUpperCase()}]}),
    JSON.stringify({...manifest,files:[{...file,after:file.after+'\n'}]}),
    JSON.stringify({...manifest,files:[{...manifest.files[2],before:null}]}),
    JSON.stringify({...manifest,channel:'unknown'}),JSON.stringify({...manifest,version:'2.0.1/../x'}),
    JSON.stringify({...manifest,installRoot:'C:/wrong'}),JSON.stringify(manifest).replace('{','{"\\u0076ersion":"2.0.1",'),
    JSON.stringify(manifest).replace('"path":','"path":"dist/daemon.mjs","path":'));
  await put(root,'invalid.json',JSON.stringify(invalid));
  await execute(String.raw`
$valid = $control.ExpectedManifestHash
$control.ExpectedManifestHash = '0' * 64
Reject { Run Check } 'trusted digest'
$control.ExpectedManifestHash = $valid.ToUpperInvariant()
Reject { Run Check } 'Invalid trusted'
$control.ExpectedManifestHash = $valid
$control.BackupRoot = Join-Path $install 'backups'
Reject { Run Check } 'disjoint'
$control.BackupRoot = $backup
foreach ($invalid in ([IO.File]::ReadAllText((Join-Path $PSScriptRoot 'invalid.json')) | ConvertFrom-Json)) {
    [IO.File]::WriteAllText($manifest,$invalid)
    $control.ExpectedManifestHash = (Get-FileHash $manifest).Hash.ToLowerInvariant()
    Reject { Run Apply } 'Invalid|prohibited|duplicate|unknown'
}
[IO.File]::WriteAllText($manifest,$original)
$control.ExpectedManifestHash = $valid
$extra = Join-Path $pkg 'payload/user-secret'
[IO.File]::WriteAllText($extra,'extra')
Reject { Run Apply } 'Undeclared'
[IO.File]::Delete($extra)
$hard = Join-Path $PSScriptRoot 'hard-linked'
New-Item -ItemType HardLink -Path $hard -Target $target | Out-Null
Reject { Run Apply } 'linked'
[IO.File]::Delete($hard)
$redirect = Join-Path $install 'desktop-cli'
$outside = Join-Path $PSScriptRoot 'outside'
[IO.Directory]::CreateDirectory($outside) | Out-Null
New-Item -ItemType Junction -Path $redirect -Target $outside | Out-Null
Reject { Run Apply } 'reparse point'
[IO.Directory]::Delete($redirect)
if ((Get-ChildItem -LiteralPath $outside -Force).Count -gt 0) { throw 'Wrote through link' }
if (Test-Path -LiteralPath $backup) { throw 'Rejected operation wrote the backup root' }
[IO.Directory]::CreateDirectory($backup) | Out-Null
[IO.File]::WriteAllText((Join-Path $backup 'existing.data'),'original')
Reject { Run Apply } 'Unknown or incomplete'
Exact (Join-Path $backup 'existing.data') 'original'
Exact $target 'daemon-0'
`);
});

test('interrupted update rolls back only recognized bytes and never overwrites unknown changes',options,async t=>{
  const {execute} = await fixture(t);
  await execute(String.raw`
Run Apply
$slot = Join-Path $backup 'attempt-000001'
# Simulate the process exiting between replacements and the final receipt.
[IO.File]::Delete((Join-Path $slot 'applied.json'))
[IO.File]::WriteAllText($index,'old-index')
[IO.File]::WriteAllText($target,'external-change')
Reject { Run Verify } 'No completed'
Reject { Run Apply } 'needs recovery'
Reject { Run Rollback } 'Unknown installation preimage'
Exact $target 'external-change'
Exact $index 'old-index'
[IO.File]::WriteAllText($target,'daemon-1')
Run Rollback
Run VerifyRollback
Exact $target 'daemon-0'
Exact $index 'old-index'
`);
});
