import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const scripts = path.resolve(import.meta.dirname,'..');
const panel = 'dist/control-panel/';
const profile = panel+'CodexImSuiteControlPanel.exe.WebView2/cache';
const receipt = panel+'control-panel-deployment-receipt.json';
const cli = 'desktop-cli/0.177.4/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe';
const options = {skip:process.platform !== 'win32', timeout:100000};

async function put(root,name,value) {
  const file = path.join(root,name);
  await mkdir(path.dirname(file),{recursive:true});
  await writeFile(file,value);
}
async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(),'suite-package-'));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:100}));
  for (const name of ['new-suite-update.ps1','suite-update-engine.ps1','live-reviewed-deployment.ps1']) {
    await copyFile(path.join(scripts,name),path.join(root,name));
  }
  const publisher = await readFile(path.join(scripts,'sync-live-skill.ps1'),'utf8');
  const panelHash = publisher.match(/^function Get-ControlPanelDeploymentHash [\s\S]*?^\}/m)?.[0];
  assert.ok(panelHash);
  const baseline = path.join(root,'baseline'), candidate = path.join(root,'candidate');
  await put(baseline,'dist/daemon.mjs','previous');
  await put(baseline,'.suite-release.json','unchanged-full-release');
  await put(baseline,'config.env','never-package');
  await put(candidate,'dist/daemon.mjs','candidate');
  const run = async body => {
    await put(root,'suite-update.ps1',String.raw`
$ErrorActionPreference = 'Stop'
$OutputEncoding = [Text.UTF8Encoding]::new($false,$true)
[Console]::InputEncoding = $OutputEncoding
[Console]::OutputEncoding = $OutputEncoding
$builder = Join-Path $PSScriptRoot 'new-suite-update.ps1'
$engine = Join-Path $PSScriptRoot 'suite-update-engine.ps1'
$installed = Join-Path $PSScriptRoot 'baseline'
$source = Join-Path $PSScriptRoot 'candidate'
$outputDir = Join-Path $PSScriptRoot 'artifact'
$build = @{Version='2.0.1';Channel='preview';Notes='中文升级摘要';CandidateRoot=$source;OutputRoot=$outputDir;BaselineRoot=$installed}
function Reject([scriptblock]$Action,[string]$Reason) {
    try { & $Action | Out-Null } catch { if ($_.Exception.Message -notmatch $Reason) { throw }; return }
    throw ('Expected packager rejection: '+$Reason)
}
`+panelHash+'\n'+body+"\nWrite-Output 'ok'\n");
    const result = spawnSync('pwsh.exe',['-NoProfile','-NonInteractive','-File',path.join(root,'suite-update.ps1')],
      {cwd:root,encoding:'utf8',windowsHide:true,timeout:90000});
    assert.equal(result.status,0,result.stderr || result.error?.message);
    assert.match(result.stdout,/ok/);
  };
  return {root,baseline,candidate,run};
}

const fleetBefore = process.env.CTI_TEST_FLEET_BASELINE;
const fleetAfter = process.env.CTI_TEST_FLEET_CANDIDATE;
test('3.4 requires the pinned supervisor and speech CLI alongside the daemon and full panel, with offline rollback', {
  ...options, skip: options.skip || !fleetBefore || !fleetAfter,
}, async t => {
  const {baseline,candidate,run} = await fixture(t);
  const pinned = ['scripts/supervisor-windows.ps1','dist/speech-control-cli.mjs'];
  for (const [directory,tag,source] of [[baseline,'before',fleetBefore],[candidate,'after',fleetAfter]]) {
    for (const name of pinned) await put(directory,name,await readFile(path.join(source,name)));
    for (const file of ['CodexImSuiteControlPanel.exe','CodexImSuiteControlPanel.pdb','Microsoft.Web.WebView2.Core.xml',
      'Microsoft.Web.WebView2.WinForms.xml','wwwroot/index.html','wwwroot/assets/index.js','wwwroot/assets/index.css']) {
      await put(directory,panel+file,tag);
    }
  }
  await run(String.raw`
$build.Version = '3.4.1'
Reject { & $builder @build } 'unsupported package (directory|file)'
$build.Version = '3.4.0'
$policy = (& $engine -CliPolicy).fleet
$other = Join-Path $source 'scripts/daemon.ps1'
[IO.File]::WriteAllText($other,'not approved')
Reject { & $builder @build } 'unsupported package file'
[IO.File]::Delete($other)
$speech = Join-Path $source 'dist/speech-control-cli.mjs'
$bytes = [IO.File]::ReadAllBytes($speech)
[IO.File]::Delete($speech)
Reject { & $builder @build } 'pinned fleet component'
[IO.File]::WriteAllBytes($speech, $bytes)
$p = & $builder @build
$call = @{InstallRoot=$installed;PackageRoot=$outputDir;BackupRoot=(Join-Path $PSScriptRoot 'rollback');ExpectedManifestHash=$p.manifestHash}
function CheckPinned([string]$side) {
    foreach ($file in $policy.pins.Keys) {
        if ((Get-FileHash -LiteralPath (Join-Path $installed $file)).Hash.ToLowerInvariant() -cne $policy.pins[$file][$side]) {
            throw 'wrong fleet component bytes'
        }
    }
}
& $engine @call -Action Apply
[IO.Directory]::Move($outputDir, (Join-Path $PSScriptRoot 'detached'))
& $engine @call -Action Verify
CheckPinned 'after'
& $engine @call -Action Rollback
& $engine @call -Action VerifyRollback
CheckPinned 'before'
`);
  for (const file of pinned) {
    assert.deepEqual(await readFile(path.join(baseline,file)),await readFile(path.join(fleetBefore,file)));
  }
});

test('reviewed daemon, complete panel and CLI re-materialize through the engine with the established panel receipt hash',options,async t=>{
  const {root,baseline,candidate,run} = await fixture(t);
  for (const [dir,tag] of [[baseline,'old'],[candidate,'next']]) {
    await put(dir,panel+'CodexImSuiteControlPanel.exe',tag);
    await put(dir,panel+'CodexImSuiteControlPanel.pdb','unchanged');
    await put(dir,panel+'wwwroot/index.html','<script src="./assets/'+tag+'.js"></script>');
    await put(dir,panel+'wwwroot/assets/'+tag+'.js',tag);
    await put(dir,panel+'wwwroot/assets/'+tag+'.css',tag);
    await put(dir,panel+'wwwroot/assets/icon.png','image');
    await put(dir,receipt,'private-old-receipt-'+tag);
    await put(dir,profile,'do-not-touch-'+tag);
  }
  await put(candidate,cli,'cli');
  await run(String.raw`
$old = Get-ControlPanelDeploymentHash (Join-Path $installed 'dist/control-panel')
$expected = Get-ControlPanelDeploymentHash (Join-Path $source 'dist/control-panel')
$p = & $builder @build
if ($p.manifestHash -cne (Get-FileHash $p.manifestPath).Hash.ToLowerInvariant()) { throw 'manifest digest' }
if ($p.outputRoot -cne $outputDir) { throw 'wrong output' }
Reject { & $builder @build } 'new directory'
$receipt = Get-Content -LiteralPath (Join-Path $outputDir 'payload/dist/control-panel/control-panel-deployment-receipt.json') -Encoding UTF8 -Raw | ConvertFrom-Json
if ($receipt.sourceHash -cne $expected -or $receipt.deployedHash -cne $expected -or $receipt.previousHash -cne $old) { throw 'wrong closure hash' }
$call = @{InstallRoot=$installed;PackageRoot=$outputDir;BackupRoot=(Join-Path $PSScriptRoot 'rollback');ExpectedManifestHash=$p.manifestHash}
& $engine @call -Action Apply
& $engine @call -Action Verify
if ((Get-ControlPanelDeploymentHash (Join-Path $installed 'dist/control-panel')) -cne $expected) { throw 'installed panel diverged' }
& $engine @call -Action Rollback
& $engine @call -Action VerifyRollback
if ((Get-ControlPanelDeploymentHash (Join-Path $installed 'dist/control-panel')) -cne $old) { throw 'rollback panel diverged' }
`);
  const raw = await readFile(path.join(root,'artifact/manifest.json'),'utf8');
  const m = JSON.parse(raw);
  assert.deepEqual([m.version,m.channel,m.notes],['2.0.1','preview','中文升级摘要']);
  assert.ok(!/WebView2\/|config\.env|\.suite-release/.test(raw));
  assert.equal(m.files.find(f=>f.path===cli).before,null);
  for (const ext of ['js','css']) assert.equal(m.files.find(f=>f.path.endsWith('old.'+ext)).after,null);
  for (const row of m.files.filter(f=>f.after)) {
    assert.equal(row.after,hash(await readFile(path.join(root,'artifact/payload',row.path))));
  }
  assert.equal(await readFile(path.join(baseline,receipt),'utf8'),'private-old-receipt-old');
  assert.equal(await readFile(path.join(baseline,profile),'utf8'),'do-not-touch-old');
  assert.equal(await readFile(path.join(baseline,'.suite-release.json'),'utf8'),'unchanged-full-release');
  assert.equal(await readFile(path.join(candidate,receipt),'utf8'),'private-old-receipt-next');
  const generated = await readFile(path.join(root,'artifact/payload',receipt),'utf8');
  assert.ok(!generated.includes(root.replaceAll('\\','\\\\')) && !generated.includes('private-old-receipt'));
});

test('a partial update reads only its own component, blocks links, private files, mixed roots and incomplete panels',options,async t=>{
  const {root,candidate,baseline,run} = await fixture(t);
  await put(candidate,'config.env','forbidden');
  await put(baseline,panel+'unexpected.dat','unrelated');
  await run(String.raw`
Reject { & $builder @build } 'unsupported package file'
[IO.File]::Delete((Join-Path $source 'config.env'))
$stage = Join-Path $source 'dist/daemon.mjs'
$linked = Join-Path $PSScriptRoot 'linked'
New-Item -ItemType HardLink -Path $linked -Target $stage | Out-Null
Reject { & $builder @build } 'linked'
[IO.File]::Delete($linked)
$wrong = Join-Path $source 'dist/control-panel'
New-Item -ItemType Junction -Path $wrong -Target $installed | Out-Null
Reject { & $builder @build } 'redirected'
[IO.Directory]::Delete($wrong)
[IO.Directory]::CreateDirectory($wrong) | Out-Null
Reject { & $builder @build } 'Incomplete candidate'
[IO.Directory]::Delete($wrong)
$build.OutputRoot = Join-Path $installed 'updates'
Reject { & $builder @build } 'disjoint'
$build.OutputRoot = $outputDir
$build.Channel = 'stable'
$p = & $builder @build
if ($p.files -ne 1) { throw 'unrelated panel included' }
`);
  const m = JSON.parse(await readFile(path.join(root,'artifact/manifest.json'),'utf8'));
  assert.deepEqual(m.files,[{path:'dist/daemon.mjs',before:hash('previous'),after:hash('candidate')}]);
  assert.equal(m.channel,'stable');
});
