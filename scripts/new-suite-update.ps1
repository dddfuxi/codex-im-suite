#requires -Version 7.2
# Materialize already-reviewed components only. No build, service, trust, or
# release-marker operation is implied by generating a portable set of bytes.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Version,
    [Parameter(Mandatory)][ValidateSet('preview','stable')][string]$Channel,
    [Parameter(Mandatory)][string]$Notes,
    [Parameter(Mandatory)][string]$CandidateRoot,
    [Parameter(Mandatory)][string]$OutputRoot,
    [string]$BaselineRoot = (Join-Path ([Environment]::GetFolderPath('UserProfile')) '.codex/skills/claude-to-im')
)
$ErrorActionPreference = 'Stop'
$utf8 = [Text.UTF8Encoding]::new($false,$true)
$OutputEncoding = $utf8
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8
. (Join-Path $PSScriptRoot 'live-reviewed-deployment.ps1')
$semver = '(?:0|[1-9][0-9]{0,8})(?:\.(?:0|[1-9][0-9]{0,8})){2}'
if ($Version -cnotmatch ('\A'+$semver+'\z') -or $Channel -cnotin @('preview','stable') -or
    !$Notes.Trim() -or $Notes.Length -gt 8192 -or $Notes.Contains([char]0)) { throw 'Invalid release metadata.' }

function Get-PackageDirectory([string]$Value,[bool]$New) {
    if ($Value -cnotmatch '\A[A-Za-z]:[\\/]' -or $Value.Substring(2).Contains(':') -or
        $Value -match '(?:^|[\\/])(?:\.{1,2}|[^\\/]*[. ]|[^\\/]*~[0-9]+)(?:[\\/]|\z)' -or
        $Value -match '[\x00-\x1f*?"<>|]') { throw 'Expected absolute local package directory.' }
    $path = [IO.Path]::GetFullPath($Value).TrimEnd('\','/')
    if ($path.Length -le 3) { throw 'A drive root is not a package directory.' }
    if ($New) {
        Assert-SafePath ([IO.Path]::GetDirectoryName($path)) $false | Out-Null
        if (Assert-SafePath $path $false $true) { throw 'OutputRoot must be a new directory.' }
    } else { Assert-SafePath $path $false | Out-Null }
    return $path
}

$baseline = Get-PackageDirectory $BaselineRoot $false
$candidate = Get-PackageDirectory $CandidateRoot $false
$output = Get-PackageDirectory $OutputRoot $true
$parent = [IO.Path]::GetDirectoryName($output)
$roots = @($baseline,$candidate,$output)
foreach ($i in 0..2) {
    foreach ($j in 0..2) {
        if ($i -ne $j -and ($roots[$i] + '\').StartsWith($roots[$j] + '\',[StringComparison]::OrdinalIgnoreCase)) {
            throw 'Baseline, candidate and output directories must be disjoint.'
        }
    }
}
$profileDir = [Environment]::GetFolderPath('UserProfile')
foreach ($protected in @('.codex/skills/claude-to-im','.codex/skills/claude-to-im-core','.claude-to-im')) {
    $root = [IO.Path]::GetFullPath((Join-Path $profileDir $protected))
    if (($output+'\').StartsWith($root+'\',[StringComparison]::OrdinalIgnoreCase)) {
        throw 'A package cannot be written to an installed skill or user state.'
    }
}

$panel = 'dist/control-panel/'
$exe = $panel + 'CodexImSuiteControlPanel.exe'
$receipt = $panel + 'control-panel-deployment-receipt.json'
$index = $panel + 'wwwroot/index.html'
$fixedPanel = @($exe, $index, $receipt,
    ($panel + 'CodexImSuiteControlPanel.pdb'), ($panel + 'Microsoft.Web.WebView2.Core.xml'),
    ($panel + 'Microsoft.Web.WebView2.WinForms.xml'))
$assetPattern = '\Adist/control-panel/wwwroot/assets/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}\.(?:js|css|png|webp|svg|ico)\z'
$engine = Join-Path $PSScriptRoot 'suite-update-engine.ps1'
$cli = & $engine -CliPolicy
$fleetPackage = $Version -ceq $cli.fleet.version
$legacyCli = [version]$Version -lt [version]'3.1.0'
$cliPaths = if ($legacyCli) { @($cli.entrypoint) } else { $cli.pins.Keys }

function Test-ComponentDirectory([string]$Relative) {
    if ($fleetPackage -and $Relative -ceq 'scripts') { return $true }
    if ($Relative -cin @('dist','dist/control-panel','dist/control-panel/wwwroot','dist/control-panel/wwwroot/assets','desktop-cli')) {
        return $true
    }
    foreach ($file in $cliPaths) {
        if ($file.StartsWith($Relative+'/',[StringComparison]::Ordinal)) { return $true }
    }
    return $false
}

# Scan the supplied tree only. A partial (e.g. CLI-only) update never walks
# unrelated installed directories or reads any WebView profile contents.
function Get-ComponentInventory([string]$Root,[bool]$PanelOnly) {
    $inventory = [Collections.Generic.Dictionary[string,string]]::new([StringComparer]::OrdinalIgnoreCase)
    $queue = [Collections.Generic.Queue[string]]::new()
    $queue.Enqueue($Root)
    $count = 0
    while ($queue.Count) {
        foreach ($entry in [IO.DirectoryInfo]::new($queue.Dequeue()).EnumerateFileSystemInfos()) {
            if ((++$count) -gt 2048 -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                throw 'Excessive or redirected package input.'
            }
            $relative = [IO.Path]::GetRelativePath($Root,$entry.FullName).Replace('\','/')
            if ($PanelOnly) { $relative = $panel + $relative }
            if ($entry -is [IO.DirectoryInfo]) {
                if ($relative -ieq ($panel+'CodexImSuiteControlPanel.exe.WebView2')) { continue }
                if (!(Test-ComponentDirectory $relative)) { throw 'Unsupported package directory.' }
                $queue.Enqueue($entry.FullName)
                continue
            }
            if (($relative -cnotin $fixedPanel -and $relative -cne 'dist/daemon.mjs' -and
                !($fleetPackage -and $relative -cin $cli.fleet.pins.Keys) -and
                $relative -cnotin $cliPaths -and $relative -cnotmatch $assetPattern) -or
                $relative -match '/(?:con|prn|aux|nul|com[0-9]|lpt[0-9])\.' -or $inventory.ContainsKey($relative)) {
                throw 'Duplicate or unsupported package file.'
            }
            if (!$PanelOnly -and $entry.Length -lt 1) { throw 'Empty candidate file.' }
            $inventory.Add($relative,(Get-SafeHash $entry.FullName))
        }
    }
    return $inventory
}

# Match ControlPanelDeploymentReceipt.ComputeHash and the narrow panel publisher:
# culture-insensitive-to-case ordering of path + LF + upper-case file SHA-256.
function Get-PanelDigest($Inventory) {
    $entries = [Collections.Generic.List[string]]::new()
    foreach ($path in $Inventory.Keys) {
        if ($path.StartsWith($panel,[StringComparison]::Ordinal) -and $path -cne $receipt) {
            $entries.Add($path.Substring($panel.Length) + [char]10 + $Inventory[$path].ToUpperInvariant())
        }
    }
    $entries.Sort([StringComparer]::CurrentCultureIgnoreCase)
    $bytes = $utf8.GetBytes(($entries -join [char]10))
    return [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes)).ToLowerInvariant()
}

function Assert-SameInventory($Expected,$Actual) {
    if ($Expected.Count -ne $Actual.Count) { throw 'Component input changed while packaging.' }
    foreach ($name in $Expected.Keys) {
        if (!$Actual.ContainsKey($name) -or $Actual[$name] -cne $Expected[$name]) { throw 'Component input changed while packaging.' }
    }
}

$inputs = Get-ComponentInventory $candidate $false
$includePanel = Assert-SafePath (Join-Path $candidate 'dist/control-panel') $false $true
$includeCli = Assert-SafePath (Join-Path $candidate 'desktop-cli') $false $true
if (!$inputs.Count) { throw 'Supply an explicit daemon, complete panel or a pinned desktop CLI.' }
if ($fleetPackage) {
    foreach ($path in $cli.fleet.pins.Keys) {
        if (!$inputs.ContainsKey($path) -or $inputs[$path] -cne $cli.fleet.pins[$path].after -or
            (Get-SafeHash (Join-Path $baseline $path) $true) -cne $cli.fleet.pins[$path].before) {
            throw 'Invalid pinned fleet component digest or preimage.'
        }
    }
}
if ($includeCli) {
    foreach ($file in $cliPaths) {
        if (!$inputs.ContainsKey($file) -or (!$legacyCli -and $inputs[$file] -cne $cli.pins[$file])) {
            throw 'Incomplete or unverified desktop CLI bundle.'
        }
    }
}
$originalPanel = Join-Path $baseline 'dist/control-panel'
$previous = [Collections.Generic.Dictionary[string,string]]::new([StringComparer]::OrdinalIgnoreCase)
$after = [Collections.Generic.Dictionary[string,object]]::new([StringComparer]::OrdinalIgnoreCase)
foreach ($name in $inputs.Keys) { $after.Add($name,$inputs[$name]) }
if ($includePanel) {
    if (!$inputs.ContainsKey($exe) -or !$inputs.ContainsKey($index)) { throw 'Incomplete candidate control panel.' }
    if (Assert-SafePath $originalPanel $false $true) { $previous = Get-ComponentInventory $originalPanel $true }
    foreach ($name in $previous.Keys) {
        if ($name -ceq $receipt) { continue }
        if ($inputs.ContainsKey($name)) {
            if ($name -cnotin $inputs.Keys) { throw 'Case-only panel renames are unsupported.' }
        } elseif ($name -cmatch $assetPattern) {
            $after.Add($name,$null)
        } else { throw 'The candidate would leave an unmanaged panel file.' }
    }
    # Candidate deployment metadata never supplies the source or deployed hash.
    $panelHash = Get-PanelDigest $inputs
    $previousHash = if ($previous.Count) { Get-PanelDigest $previous }
    $executable = Get-Item -LiteralPath (Join-Path $candidate $exe) -Force
    $panelReceipt = [ordered]@{
        schema='codex-im-suite/control-panel-deployment/v1'; mode='control-panel-only'
        generatedAt=(Get-Date).ToString('yyyy-MM-dd HH:mm:ss'); releaseRunId="suite-update-$Channel-$Version"
        sourceHash=$panelHash; deployedHash=$panelHash; previousHash=$previousHash; backupPath=$null
        executable=[ordered]@{
            Path='CodexImSuiteControlPanel.exe'; Exists=$true; Hash=$inputs[$exe].Substring(0,12).ToUpperInvariant()
            Length=$executable.Length; Modified=$executable.LastWriteTime.ToString('yyyy-MM-dd HH:mm:ss')
        }
    }
    $after[$receipt] = $null
}
if ($after.Count -gt 256) { throw 'Update package file count exceeds the engine limit.' }
$before = @{}
foreach ($name in $after.Keys) {
    $before[$name] = Get-SafeHash (Join-Path $baseline $name) $true
    if ($name -ceq 'dist/daemon.mjs' -and !$before[$name]) { throw 'A daemon update requires an installed preimage.' }
    if ($name.StartsWith($panel,[StringComparison]::Ordinal) -and $before[$name] -cne $previous[$name]) {
        throw 'Panel preimage changed while packaging.'
    }
}

# Use a new sibling for validation; no partially built directory ever becomes
# OutputRoot. Retain an interrupted stage for inspection instead of overwriting it.
$stage = Join-Path $parent ('.suite-update-building-' + [Guid]::NewGuid().ToString('N'))
if (Assert-SafePath $stage $false $true) { throw 'Staging collision.' }
New-SafeDirectory $parent $stage
$payload = Join-Path $stage 'payload'
New-SafeDirectory $stage $payload
foreach ($name in $inputs.Keys) {
    if ($name -ceq $receipt) { continue }
    $destination = Join-Path $payload $name
    New-SafeDirectory $payload ([IO.Path]::GetDirectoryName($destination))
    Copy-NewFile (Join-Path $candidate $name) $destination
    if ((Get-SafeHash $destination) -cne $inputs[$name]) { throw 'Staged candidate changed.' }
}
if ($includePanel) {
    $copiedPanel = Get-ComponentInventory (Join-Path $payload 'dist/control-panel') $true
    if ((Get-PanelDigest $copiedPanel) -cne $panelHash) { throw 'The packaged panel does not match its reviewed closure.' }
    $recordPath = Join-Path $payload $receipt
    Write-NewJson $recordPath $panelReceipt
    $after[$receipt] = Get-SafeHash $recordPath
    if (Assert-SafePath $originalPanel $false $true) {
        Assert-SameInventory $previous (Get-ComponentInventory $originalPanel $true)
    } elseif ($previous.Count) { throw 'Installed panel disappeared while packaging.' }
}
Assert-SameInventory $inputs (Get-ComponentInventory $candidate $false)
$files = @(foreach ($name in ($after.Keys | Sort-Object)) {
    [ordered]@{path=$name;before=$before[$name];after=$after[$name]}
})
$manifest = Join-Path $stage 'manifest.json'
Write-NewJson $manifest ([ordered]@{schema='suite-update/v1';version=$Version;channel=$Channel;notes=$Notes;files=$files})
$digest = Get-SafeHash $manifest
$probeRoot = Join-Path $parent ('.suite-update-check-' + [Guid]::NewGuid().ToString('N'))
$check = @{
    Action='Check'; InstallRoot=$baseline; PackageRoot=$stage; BackupRoot=$probeRoot; ExpectedManifestHash=$digest
}
& $engine @check | Out-Null
Assert-SafePath $stage $false | Out-Null
if ((Get-SafeHash $manifest) -cne $digest -or (Assert-SafePath $output $false $true) -or
    [IO.Path]::GetDirectoryName($stage) -ine $parent -or [IO.Path]::GetDirectoryName($output) -ine $parent) {
    throw 'Output or stage changed during validation.'
}
[IO.Directory]::Move($stage, $output)
[pscustomobject]@{
    manifestHash=$digest; manifestPath=(Join-Path $output 'manifest.json'); outputRoot=$output
    version=$Version; channel=$Channel; files=$files.Count
}
