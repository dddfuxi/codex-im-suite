#requires -Version 7.2
<#
.SYNOPSIS
Build an UNAPPROVED daemon + control-panel update after package-main-release.ps1.
.DESCRIPTION
Checks the two local release trees against an explicitly selected release run
and both installed preimages. This is not proof that the release preflight ran,
a full suite upgrade, or authorization to publish/install. Never sources a CLI,
a missing panel companion, or any other payload from the installed baseline.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Version,
    [Parameter(Mandatory)][ValidateSet('preview','stable')][string]$Channel,
    [Parameter(Mandatory)][string]$Notes,
    [Parameter(Mandatory)][string]$OutputRoot,
    [Parameter(Mandatory)][ValidatePattern('\A[A-Za-z0-9][A-Za-z0-9_.-]{0,127}\z')][string]$ExpectedReleaseRunId,
    [Parameter(Mandatory)][string]$ExpectedBaselineDaemonHash,
    [Parameter(Mandatory)][string]$ExpectedBaselinePanelHash,
    [string]$BaselineRoot = (Join-Path ([Environment]::GetFolderPath('UserProfile')) '.codex/skills/claude-to-im')
)
$ErrorActionPreference = 'Stop'
$utf8 = [Text.UTF8Encoding]::new($false,$true)
$OutputEncoding = $utf8
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8
. (Join-Path $PSScriptRoot 'shared.ps1')
. (Join-Path $PSScriptRoot 'live-reviewed-deployment.ps1')

function Resolve-ReviewDirectory([string]$Value) {
    if ($Value -cnotmatch '\A[A-Za-z]:[\\/]' -or $Value.Substring(2).Contains(':') -or
        $Value -match '(?:^|[\\/])(?:\.{1,2}|[^\\/]*[. ]|[^\\/]*~[0-9]+)(?:[\\/]|\z)' -or
        $Value -match '[\x00-\x1f*?"<>|]') { throw 'Expected an absolute local directory.' }
    $path = [IO.Path]::GetFullPath($Value).TrimEnd('\','/')
    if ($path.Length -le 3) { throw 'A drive root cannot be used for review.' }
    return $path
}

# Check directories before recursive fingerprinting. No links or profile data
# are accepted in release inputs, even in excluded runtime subdirectories.
function Get-ReviewTree([string]$Root) {
    Assert-SafePath $Root $false | Out-Null
    $pending = [Collections.Generic.Queue[string]]::new()
    $pending.Enqueue($Root)
    $count = 0
    while ($pending.Count) {
        foreach ($item in [IO.DirectoryInfo]::new($pending.Dequeue()).EnumerateFileSystemInfos()) {
            if ((++$count) -gt 4096 -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
                $item.Name -ieq 'CodexImSuiteControlPanel.exe.WebView2') { throw 'Redirected, private or excessive review tree.' }
            if ($item -is [IO.DirectoryInfo]) { $pending.Enqueue($item.FullName); continue }
            if ((Get-Item -LiteralPath $item.FullName -Force).LinkType) { throw 'Linked review file.' }
            $item.FullName
        }
    }
}

function Get-ReleaseReview([string]$Root,[string]$Target) {
    $marker = Join-Path $Root '.suite-release.json'
    $fingerprint = Get-SafeHash $marker
    $record = Read-SafeText $marker 1048576 | ConvertFrom-Json -Depth 16
    if ($record.schema -cne 'codex-im-suite/release-fingerprint/v1' -or
        $record.releaseRunId -isnot [string] -or $record.releaseRunId -cne $ExpectedReleaseRunId -or
        $record.targetName -cne $Target -or $record.targetRole -cne ('generated ' + $Target)) {
        throw 'Unexpected release run, layout or fingerprint schema.'
    }
    $manifestPath = Join-Path $Root 'suite.manifest.json'
    $manifestHash = Get-SafeHash $manifestPath
    $suite = Read-SafeText $manifestPath 1048576 | ConvertFrom-Json -Depth 32
    if ($suite.name -cne 'codex-im-suite' -or $record.suite.name -cne $suite.name -or
        !$suite.extensionProtocol.id -or $record.suite.extensionProtocol -cne $suite.extensionProtocol.id -or
        $suite.version -isnot [string] -or !$suite.version.Trim() -or $record.suite.version -cne $suite.version -or
        $record.content.'suite.manifest' -cne $manifestHash.Substring(0,12).ToUpperInvariant()) {
        throw 'Release suite manifest does not match its fingerprint.'
    }
    $dist = Join-Path $Root 'packages/bridge-runtime/dist'
    $wwwroot = Join-Path $Root 'wwwroot'
    $daemon = Join-Path $dist 'daemon.mjs'
    $exe = Join-Path $Root 'CodexImSuiteControlPanel.exe'
    $files = [Collections.Generic.Dictionary[string,string]]::new([StringComparer]::Ordinal)
    $files.Add('dist/daemon.mjs',(Get-SafeHash $daemon))
    foreach ($name in @('CodexImSuiteControlPanel.exe','CodexImSuiteControlPanel.pdb',
            'Microsoft.Web.WebView2.Core.xml','Microsoft.Web.WebView2.WinForms.xml')) {
        $hash = Get-SafeHash (Join-Path $Root $name) ($name -cne 'CodexImSuiteControlPanel.exe')
        if ($hash) { $files.Add(('dist/control-panel/' + $name),$hash) }
    }
    foreach ($file in (Get-ReviewTree $wwwroot)) {
        $name = [IO.Path]::GetRelativePath($Root,$file).Replace('\','/')
        if ($name -cne 'wwwroot/index.html' -and
            $name -cnotmatch '\Awwwroot/assets/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}\.(?:js|css|png|webp|svg|ico)\z') {
            throw 'Unsupported control panel web asset.'
        }
        $files.Add(('dist/control-panel/' + $name),(Get-SafeHash $file))
    }
    if (!$files.ContainsKey('dist/control-panel/wwwroot/index.html')) { throw 'Missing control panel index.' }
    Get-ReviewTree $dist | Out-Null
    $exclude = @('node_modules','bin','obj','.git','coverage','.turbo','.next','control-panel','release','CodexImSuiteControlPanel.exe.WebView2')
    $exeHash = $files['dist/control-panel/CodexImSuiteControlPanel.exe'].Substring(0,12).ToUpperInvariant()
    if ($record.panel.Exists -isnot [bool] -or !$record.panel.Exists -or $record.panel.Hash -cne $exeHash -or
        $record.panel.Length -ne (Get-Item -LiteralPath $exe -Force).Length -or
        $record.content.'panel.exe' -cne $exeHash -or
        $record.content.'panel.wwwroot' -cne (Get-ReleaseContentHash -Paths @($wwwroot)) -or
        $record.content.'runtime.dist' -cne (Get-ReleaseContentHash -Paths @($dist) -ExcludeDirectories $exclude) -or
        (Get-SafeHash $marker) -cne $fingerprint) { throw 'Release fingerprint disagrees with the current component bytes.' }
    [pscustomobject]@{
        markerHash=$fingerprint; manifestHash=$manifestHash; files=$files; suiteVersion=$suite.version
        identity=($record.suite | ConvertTo-Json -Compress -Depth 4)
        content=($record.content | ConvertTo-Json -Compress -Depth 4)
    }
}

function Assert-SameRelease($A,$B) {
    if ($A.manifestHash -cne $B.manifestHash -or $A.identity -cne $B.identity -or
        $A.content -cne $B.content -or $A.files.Count -ne $B.files.Count) { throw 'Release inventories differ.' }
    foreach ($name in $A.files.Keys) {
        if ($A.files[$name] -cne $B.files[$name]) { throw 'Release component bytes differ.' }
    }
}

foreach ($digest in @($ExpectedBaselineDaemonHash,$ExpectedBaselinePanelHash)) {
    if ($digest -cnotmatch '\A[0-9a-f]{64}\z') { throw 'Explicit lowercase baseline SHA-256 hashes are required.' }
}
$suiteRoot = Get-SuiteRoot
$release = Join-Path $suiteRoot 'release'
$portable = Join-Path $release 'portable'
$installer = Join-Path $release 'installer/payload'
$output = Resolve-ReviewDirectory $OutputRoot
$baseline = Resolve-ReviewDirectory $BaselineRoot
$parent = [IO.Path]::GetDirectoryName($output)
Assert-SafePath $parent $false | Out-Null
Assert-SafePath $baseline $false | Out-Null
if (Assert-SafePath $output $false $true) { throw 'OutputRoot must be a new directory.' }
$profileRoot = [Environment]::GetFolderPath('UserProfile')
$protected = @($release,$baseline,(Join-Path $profileRoot '.codex/skills'),(Join-Path $profileRoot '.claude-to-im'))
if ($env:CTI_HOME) { $protected += Resolve-ReviewDirectory $env:CTI_HOME }
foreach ($root in $protected) {
    if (($output+'\').StartsWith($root+'\',[StringComparison]::OrdinalIgnoreCase)) {
        throw 'Output must be outside release, baseline, skills and state.'
    }
}
if (($baseline+'\').StartsWith($release+'\',[StringComparison]::OrdinalIgnoreCase) -or
    ($release+'\').StartsWith($baseline+'\',[StringComparison]::OrdinalIgnoreCase)) { throw 'Baseline must be separate from release.' }
if ((Get-SafeHash (Join-Path $baseline 'dist/daemon.mjs')) -cne $ExpectedBaselineDaemonHash) {
    throw 'Installed daemon does not match the authorized baseline.'
}
$first = Get-ReleaseReview $portable 'portable artifact'
$second = Get-ReleaseReview $installer 'installer payload'
Assert-SameRelease $first $second

# Materialize only the reviewed payload. The normal package builder computes the
# complete panel preimage using its installed receipt algorithm and checks the
# engine's invariants. Keep the result private until both preimages agree.
$scratch = Join-Path $parent ('.suite-review-' + [Guid]::NewGuid().ToString('N'))
if (Assert-SafePath $scratch $false $true) { throw 'Review directory collision.' }
New-SafeDirectory $parent $scratch
try {
    $candidate = Join-Path $scratch 'candidate'
    $stage = Join-Path $scratch 'package'
    New-SafeDirectory $scratch $candidate
    foreach ($name in $first.files.Keys) {
        $source = if ($name -ceq 'dist/daemon.mjs') { 'packages/bridge-runtime/dist/daemon.mjs' }
                  else { $name.Substring('dist/control-panel/'.Length) }
        $destination = Join-Path $candidate $name
        New-SafeDirectory $candidate ([IO.Path]::GetDirectoryName($destination))
        Copy-NewFile (Join-Path $portable $source) $destination
        if ((Get-SafeHash $destination) -cne $first.files[$name]) { throw 'Release changed while staging.' }
    }
    $build = @{
        Version=$Version; Channel=$Channel; Notes=$Notes; OutputRoot=$stage
        CandidateRoot=$candidate; BaselineRoot=$baseline
    }
    $package = & (Join-Path $PSScriptRoot 'new-suite-update.ps1') @build
    $manifest = Read-SafeText $package.manifestPath 1048576 | ConvertFrom-Json -Depth 16
    $receiptName = 'dist/control-panel/control-panel-deployment-receipt.json'
    $receipt = Read-SafeText (Join-Path $stage ('payload/'+$receiptName)) 65536 | ConvertFrom-Json -Depth 8
    if ($receipt.previousHash -cne $ExpectedBaselinePanelHash) { throw 'Installed panel does not match the authorized baseline.' }
    $matched = 0
    foreach ($row in $manifest.files) {
        if ($row.path -ceq 'dist/daemon.mjs' -and $row.before -cne $ExpectedBaselineDaemonHash) { throw 'Daemon preimage changed.' }
        if ($first.files.ContainsKey($row.path)) {
            if ($row.after -cne $first.files[$row.path]) { throw 'Unexpected packaged bytes.' }
            $matched++
        } elseif ($row.path -cne $receiptName -and ($null -ne $row.after -or
            !$row.path.StartsWith('dist/control-panel/wwwroot/assets/',[StringComparison]::Ordinal))) {
            throw 'Unexpected packaged component.'
        }
        if ($null -ne $row.after -and (Get-SafeHash (Join-Path $stage ('payload/'+$row.path))) -cne $row.after) {
            throw 'Packaged payload changed.'
        }
    }
    if ($matched -ne $first.files.Count) { throw 'Incomplete packaged release.' }
    foreach ($entry in @(@($portable,'portable artifact',$first),@($installer,'installer payload',$second))) {
        $current = Get-ReleaseReview $entry[0] $entry[1]
        Assert-SameRelease $entry[2] $current
        if ($current.markerHash -cne $entry[2].markerHash) { throw 'Release marker changed during packaging.' }
    }
    if ((Get-SafeHash $package.manifestPath) -cne $package.manifestHash -or
        (Assert-SafePath $output $false $true) -or [IO.Path]::GetDirectoryName($stage) -ine $scratch -or
        [IO.Path]::GetDirectoryName($output) -ine $parent) { throw 'Package or output changed during review.' }
    Assert-SafePath $stage $false | Out-Null
    [IO.Directory]::Move($stage,$output)
    [pscustomobject]@{
        approved=$false; releaseRunId=$ExpectedReleaseRunId; suiteVersion=$first.suiteVersion
        components=@('daemon','control-panel'); baselineDaemonHash=$ExpectedBaselineDaemonHash
        baselinePanelHash=$ExpectedBaselinePanelHash; manifestHash=$package.manifestHash
        manifestPath=(Join-Path $output 'manifest.json'); outputRoot=$output
        version=$Version; channel=$Channel; files=$package.files
    }
} finally {
    # Refuse cleanup if an unexpected redirection appeared inside this private tree.
    $fullScratch = [IO.Path]::GetFullPath($scratch)
    if ([IO.Path]::GetDirectoryName($fullScratch) -ine $parent -or
        [IO.Path]::GetFileName($fullScratch) -cnotmatch '\A\.suite-review-[0-9a-f]{32}\z') { throw 'Invalid temporary review path.' }
    Get-ReviewTree $fullScratch | Out-Null
    [IO.Directory]::Delete($fullScratch,$true)
}
