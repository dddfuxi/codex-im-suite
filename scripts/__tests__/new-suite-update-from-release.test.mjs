import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const scripts = path.resolve(import.meta.dirname, '..');
const digest = value => createHash('sha256').update(value).digest('hex');
const options = {skip: process.platform !== 'win32', timeout: 120000};
const web = 'wwwroot/assets/current.js';
const symbol = 'CodexImSuiteControlPanel.pdb';
const xml = 'Microsoft.Web.WebView2.Core.xml';
const otherXml = 'Microsoft.Web.WebView2.WinForms.xml';
const exe = 'CodexImSuiteControlPanel.exe';

async function put(root, relative, bytes) {
  const file = path.join(root, relative);
  await mkdir(path.dirname(file), {recursive:true});
  await writeFile(file, bytes);
}

// Assemble both layouts using the actual copy, fingerprint and zip paths. Only
// the upstream compiler, external process management and release gate are fakes.
async function fixture(t, symbols) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'suite-release-'));
  t.after(() => rm(root, {recursive:true,force:true,maxRetries:10,retryDelay:100}));
  const scriptDir = path.join(root, 'scripts');
  await mkdir(scriptDir);
  for (const file of ['package-main-release.ps1','assemble-portable.ps1','build-installer.ps1',
    'new-suite-update-from-release.ps1','new-suite-update.ps1','suite-update-engine.ps1','live-reviewed-deployment.ps1']) {
    await copyFile(path.join(scripts,file),path.join(scriptDir,file));
  }
  await put(scriptDir, 'shared.ps1', (await readFile(path.join(scripts,'shared.ps1'),'utf8')) + `
function Get-GitText { param($SuiteRoot,$GitArgs) return 'test' }
function Clear-RunningProcessInPathForUpdate { param($Roots,$Purpose,[switch]$NoForceUpdate) }
`);
  await put(scriptDir,'validate-extension-manifests.ps1','# fixture');
  await put(scriptDir,'build-packages.ps1','param($ControlPanelOutputDir,[switch]$NoForceUpdate)');
  await put(scriptDir,'test-release-fork-health.ps1','param($Mode,[switch]$FailOnFork)\n$global:LASTEXITCODE=0');
  const packages = Object.fromEntries(['bridge-core','bridge-runtime'].map(name=>[name,{path:'packages/'+name}]));
  await put(root,'suite.manifest.json',JSON.stringify({name:'codex-im-suite',version:'0.2.0',packages,
    extensionProtocol:{id:'extension-manifest/v1',manifestDirs:['./config/mcp.d']}}));
  for (const file of ['README.md','AGENTS.md','docs/sample.md','extensions/skills/other.txt',
    'packages/bridge-core/dist/index.js','packages/bridge-runtime/scripts/other.ps1']) await put(root,file,'ignored');
  await put(root,'config/mcp.d/test.json','{"enabled":false}');
  const runtime = path.join(root,'packages/bridge-runtime/dist');
  for (const file of ['local-isolation-check-cli.mjs','model-api-control-cli.mjs','mcp-credential-status-cli.mjs',
    'mcp-credential-set-cli.mjs','isolated-mcp-worker.cjs','windows-isolation/CodexImSuite.WindowsIsolation.dll',
    'windows-isolation/CodexImSuite.WindowsIsolationHost.dll','windows-isolation/CodexImSuite.WindowsIsolationHost.deps.json',
    'windows-isolation/CodexImSuite.WindowsIsolationHost.runtimeconfig.json']) await put(runtime,file,'unrelated-runtime');
  await put(runtime,'daemon.mjs','new-daemon');
  await put(runtime,'control-panel/'+exe,'wrong-source');
  const artifacts = path.join(root,'release/artifacts/control-panel-main');
  for (const file of [exe,symbol,xml,otherXml,'wwwroot/index.html',web,'other.pdb','codex.exe','config.env']) {
    await put(artifacts,file,'fresh-'+file);
  }
  await put(root,'baseline/dist/daemon.mjs','old-daemon');
  for (const file of [exe,xml,otherXml,'wwwroot/index.html','wwwroot/assets/old.js',...(symbols?[symbol]:[])]) {
    await put(root,'baseline/dist/control-panel/'+file,'old-'+file);
  }
  const publisher = await readFile(path.join(scripts,'sync-live-skill.ps1'),'utf8');
  const panelHash = publisher.match(/^function Get-ControlPanelDeploymentHash [\s\S]*?^\}/m)?.[0];
  assert.ok(panelHash);
  return async body => {
    await put(root,'fixture.ps1',panelHash+'\n'+String.raw`
$ErrorActionPreference='Stop'
$OutputEncoding=[Text.UTF8Encoding]::new($false,$true)
[Console]::InputEncoding=$OutputEncoding
[Console]::OutputEncoding=$OutputEncoding
function dotnet { $global:LASTEXITCODE=0 }
$env:CTI_RELEASE_RUN_ID='release-fixture'
$env:CTI_HOME=Join-Path $PSScriptRoot 'fixture-state'
$publish=Join-Path $PSScriptRoot 'scripts/package-main-release.ps1'
$builder=Join-Path $PSScriptRoot 'scripts/new-suite-update-from-release.ps1'
$portable=Join-Path $PSScriptRoot 'release/portable'
$payload=Join-Path $PSScriptRoot 'release/installer/payload'
$baseline=Join-Path $PSScriptRoot 'baseline'
$output=Join-Path $PSScriptRoot 'artifact'
$build=@{
  Version='2.1.0';Channel='preview';Notes='仅更新面板与桥接';OutputRoot=$output;BaselineRoot=$baseline
  ExpectedReleaseRunId='release-fixture'
  ExpectedBaselineDaemonHash=(Get-FileHash (Join-Path $baseline 'dist/daemon.mjs')).Hash.ToLowerInvariant()
  ExpectedBaselinePanelHash=Get-ControlPanelDeploymentHash (Join-Path $baseline 'dist/control-panel')
}
function Reject([scriptblock]$Action,[string]$Reason) {
  try { & $Action | Out-Null } catch {
    if ($_.Exception.Message -notmatch $Reason) { throw }
    if (Test-Path -LiteralPath $output) { throw 'Rejected package became visible.' }
    return
  }
  throw ('Expected refusal: '+$Reason)
}
` + (symbols?'& $publish -IncludeUpdateSymbols\n':'& $publish\n') + body + "\nWrite-Output 'ok'\n");
    const result = spawnSync('pwsh.exe',['-NoProfile','-NonInteractive','-File',path.join(root,'fixture.ps1')],
      {cwd:root,encoding:'utf8',windowsHide:true,timeout:110000});
    assert.equal(result.status,0,result.stderr || result.error?.message);
    assert.match(result.stdout,/ok/);
    assert.ok(!(await readdir(root)).some(file=>file.startsWith('.suite-review-')));
    return root;
  };
}

for (const symbols of [false,true]) test('same release produces only reviewed components; symbols='+symbols,options,async t=>{
  const run = await fixture(t,symbols);
  const root = await run(String.raw`
$before=@(Get-ChildItem -LiteralPath $portable,$payload,$baseline -File -Force -Recurse | Get-FileHash | ForEach-Object { $_.Path+':'+$_.Hash })
$result=& $builder @build
if ($result.approved -ne $false -or $result.releaseRunId -cne 'release-fixture' -or
  $result.suiteVersion -cne '0.2.0' -or $result.manifestHash -cne (Get-FileHash $result.manifestPath).Hash.ToLowerInvariant()) {
  throw 'Incorrect release receipt.'
}
$after=@(Get-ChildItem -LiteralPath $portable,$payload,$baseline -File -Force -Recurse | Get-FileHash | ForEach-Object { $_.Path+':'+$_.Hash })
if (Compare-Object $before $after) { throw 'Release inputs or baseline mutated.' }
`);
  const target = path.join(root,'artifact');
  const manifest = JSON.parse(await readFile(path.join(target,'manifest.json'),'utf8'));
  assert.equal(manifest.notes,'仅更新面板与桥接');
  assert.equal(manifest.version,'2.1.0');
  const included = [exe,xml,otherXml,'wwwroot/index.html',web,...(symbols?[symbol]:[])];
  assert.deepEqual(manifest.files.map(row=>row.path).sort(),['dist/daemon.mjs',
    ...[...included,'wwwroot/assets/old.js','control-panel-deployment-receipt.json'].map(name=>'dist/control-panel/'+name)].sort());
  assert.equal(manifest.files.find(row=>row.path==='dist/daemon.mjs').after,digest('new-daemon'));
  for (const file of included) {
    assert.equal(await readFile(path.join(target,'payload/dist/control-panel',file),'utf8'),'fresh-'+file);
  }
  for (const dir of ['release/portable','release/installer/payload']) {
    const names = await readdir(path.join(root,dir));
    assert.equal(names.includes(symbol),symbols);
    assert.ok(!names.includes('other.pdb'));
  }
});

test('blocks mixed runs, companion drift, stale fingerprints, links, missing baseline consent and writes into release',options,async t=>{
  const run = await fixture(t,true);
  await run(String.raw`
$record=Join-Path $payload '.suite-release.json'
$original=[IO.File]::ReadAllBytes($record)
[IO.File]::WriteAllText($record,[IO.File]::ReadAllText($record).Replace('release-fixture','wrong-run'))
Reject { & $builder @build } 'Unexpected release run'
[IO.File]::WriteAllBytes($record,$original)
foreach ($name in @('Microsoft.Web.WebView2.WinForms.xml','Microsoft.Web.WebView2.Core.xml','CodexImSuiteControlPanel.pdb')) {
  $file=Join-Path $payload $name
  [IO.File]::WriteAllText($file,'drift')
  Reject { & $builder @build } 'component bytes differ'
  [IO.File]::Delete($file)
  Reject { & $builder @build } 'inventories differ'
  [IO.File]::Copy((Join-Path $portable $name),$file)
}
foreach ($name in @('packages/bridge-runtime/dist/daemon.mjs','wwwroot/assets/current.js','CodexImSuiteControlPanel.exe')) {
  $original=[IO.File]::ReadAllBytes((Join-Path $portable $name))
  foreach ($dir in @($portable,$payload)) { [IO.File]::WriteAllText((Join-Path $dir $name),'drift') }
  Reject { & $builder @build } 'fingerprint disagrees'
  foreach ($dir in @($portable,$payload)) { [IO.File]::WriteAllBytes((Join-Path $dir $name),$original) }
}
$link=Join-Path $payload 'wwwroot/redirect'
New-Item -ItemType Junction -Path $link -Target $baseline | Out-Null
Reject { & $builder @build } 'Redirected'
[IO.Directory]::Delete($link)
foreach ($key in @('ExpectedBaselineDaemonHash','ExpectedBaselinePanelHash')) {
  $old=$build[$key]
  $build[$key]='0'*64
  Reject { & $builder @build } 'authorized baseline'
  $build[$key]=''
  Reject { & $builder @build } 'empty string|baseline SHA-256'
  $build[$key]=$old
}
foreach ($dir in @($portable,$baseline,$env:CTI_HOME)) {
  [IO.Directory]::CreateDirectory($dir) | Out-Null
  $build.OutputRoot=Join-Path $dir 'bad-output'
  Reject { & $builder @build } 'outside release'
}
`);
});
