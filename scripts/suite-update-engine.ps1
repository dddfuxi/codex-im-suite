#requires -Version 7.2
# The caller owns local trust, lifecycle checks and the cross-process lock. This
# engine accepts one reviewed directory package; it never runs package code.
[CmdletBinding(DefaultParameterSetName='Update')]
param(
    [Parameter(Mandatory,ParameterSetName='CliPolicy')][switch]$CliPolicy,
    [Parameter(Mandatory,ParameterSetName='Update')][ValidateSet('Check','Apply','Verify','Rollback','VerifyRollback')][string]$Action,
    [Parameter(Mandatory,ParameterSetName='Update')][string]$InstallRoot,
    [Parameter(Mandatory,ParameterSetName='Update')][string]$PackageRoot,
    [Parameter(Mandatory,ParameterSetName='Update')][string]$BackupRoot,
    [Parameter(Mandatory,ParameterSetName='Update')][string]$ExpectedManifestHash
)
$ErrorActionPreference = 'Stop'
# The panel embeds this engine. Keep the packager, catalog and offline recovery on
# one allowlist, independent of any candidate-supplied package metadata.
$cliBase = 'desktop-cli/0.177.4/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/'
$cliPins = [ordered]@{
    ($cliBase + 'bin/codex.exe') = 'a7e945068d6eee4c2f6ffbaf0e7532fb1f2fbee787f87c967c0303d81a19b03b'
    ($cliBase + 'codex-package.json') = 'df2a86a9e92a784b587b1a28211cd24e8a4d50b18f0dff900b5b267548d80174'
    ($cliBase + 'bin/codex-code-mode-host.exe') = '62e3c8308cdfdb0bfe300108b10ca33fbd8ca1dc9bd6bf8c9d408501f1a85be6'
    ($cliBase + 'codex-path/rg.exe') = 'a140ac0ec5346e6aa59e13bdb09f001237632bafcede54c13b885e08efcecf64'
    ($cliBase + 'codex-resources/codex-command-runner.exe') = 'b5933ab6a17e6226f36ad45631aa387ae6951d0935a2ab1eeb94f05d23b08a8b'
    ($cliBase + 'codex-resources/codex-windows-sandbox-setup.exe') = 'f136a2e50461c972a9fd5547aa9a29e5387db9657a4f7088acec691ff3c6a123'
}
# A one-release exception, not a general script update capability. Apply,
# offline verification and recovery all use these same reviewed byte pairs.
$fleet = @{
    version = '3.4.0'
    pins = @{
        'scripts/supervisor-windows.ps1' = @{
            before = '76ab5782369722e82c8517ffe35fddd724fed648fc578fd438a7ec477e0506ab'
            after = 'c4f0fe65ddddd007e2a3b7f48ee930f49292e9a62576b4ed9d3420238908d361'
        }
        'dist/speech-control-cli.mjs' = @{
            before = 'b968db6b8df71dc3c6331836370729f9659a55e1f8eae60421fa98c3e6f14a9f'
            after = '72d66d9385aa872820e3110671226f001f70faa5f9de838958e20aa671769d1b'
        }
    }
}
if ($PSCmdlet.ParameterSetName -ceq 'CliPolicy') {
    return @{version='0.177.4';sdk='0.132.0';entrypoint=($cliBase+'bin/codex.exe');pins=$cliPins;fleet=$fleet}
}
if ($Action -in @('Apply','Rollback') -and
    ($MyInvocation.InvocationName -eq '.' -or $MyInvocation.ScriptName -ine (Join-Path $PSScriptRoot 'suite-update.ps1'))) {
    throw 'A write must be called by the trusted local suite-update.ps1 entry.'
}
$utf8 = [Text.UTF8Encoding]::new($false, $true)
$OutputEncoding = $utf8
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8
. (Join-Path $PSScriptRoot 'live-reviewed-deployment.ps1')

$hashPattern = '\A[0-9a-f]{64}\z'
$versionPattern = '(?:0|[1-9][0-9]{0,8})(?:\.(?:0|[1-9][0-9]{0,8})){2}'
if ($ExpectedManifestHash -cnotmatch $hashPattern) { throw 'Invalid trusted manifest digest.' }

function Get-UpdateRoot([string]$Value, [bool]$AllowMissing) {
    if ($Value -cnotmatch '\A[A-Za-z]:[\\/]' -or $Value.Substring(2).Contains(':') -or
        $Value -match '(?:^|[\\/])(?:\.{1,2}|[^\\/]*[. ]|[^\\/]*~[0-9]+)(?:[\\/]|\z)' -or
        $Value -match '[\x00-\x1f*?"<>|]') { throw 'Expected a plain absolute local update directory.' }
    $full = [IO.Path]::GetFullPath($Value).TrimEnd('\','/')
    if ($full.Length -le 3) { throw 'A drive root cannot be an update directory.' }
    Assert-SafePath $full $false $AllowMissing | Out-Null
    return $full
}

$install = Get-UpdateRoot $InstallRoot $false
$offline = $Action -in @('Rollback','Verify','VerifyRollback')
$package = Get-UpdateRoot $PackageRoot $offline
$backup = Get-UpdateRoot $BackupRoot (!$offline)
$roots = @($install, $package, $backup)
foreach ($i in 0..2) {
    foreach ($j in 0..2) {
        if ($i -ne $j -and ($roots[$i] + '\').StartsWith($roots[$j] + '\', [StringComparison]::OrdinalIgnoreCase)) {
            throw 'Installation, package and backup directories must be disjoint.'
        }
    }
}

function Read-UpdateJson([string]$Path, [string]$Expected = '') {
    Assert-SafePath $Path $true | Out-Null
    $stream = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
    try {
        if ($stream.Length -lt 2 -or $stream.Length -gt 262144) { throw 'Invalid update record size.' }
        $bytes = [byte[]]::new($stream.Length)
        $pos = 0
        while ($pos -lt $bytes.Length) {
            $count = $stream.Read($bytes,$pos,$bytes.Length - $pos)
            if (!$count) { throw 'Incomplete update record.' }
            $pos += $count
        }
    } finally { $stream.Dispose() }
    if ($Expected -and [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes)).ToLowerInvariant() -cne $Expected) {
        throw 'Update manifest does not match its trusted digest.'
    }
    $options = [Text.Json.JsonDocumentOptions]::new()
    $options.MaxDepth = 5
    $doc = [Text.Json.JsonDocument]::Parse($utf8.GetString($bytes), $options)
    try { return $doc.RootElement.Clone() } finally { $doc.Dispose() }
}

# JsonDocument preserves duplicate properties. Reject them before using any
# value, including duplicate names written with JSON Unicode escapes.
function Get-Fields([Text.Json.JsonElement]$Element, [string[]]$Names) {
    $record = [ordered]@{}
    foreach ($property in $Element.EnumerateObject()) {
        if ($property.Name -cnotin $Names -or $record.Contains($property.Name)) { throw 'Unknown or duplicate update field.' }
        $record[$property.Name] = $property.Value
    }
    if ($record.Count -ne $Names.Count) { throw 'Missing required update field.' }
    return $record
}

function Get-UpdateFiles([Text.Json.JsonElement]$Array) {
    if ($Array.GetArrayLength() -lt 1 -or $Array.GetArrayLength() -gt 256) { throw 'Invalid update file count.' }
    $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    $fixed = @('dist/daemon.mjs','dist/control-panel/CodexImSuiteControlPanel.exe','dist/control-panel/CodexImSuiteControlPanel.pdb',
        'dist/control-panel/Microsoft.Web.WebView2.Core.xml','dist/control-panel/Microsoft.Web.WebView2.WinForms.xml',
        'dist/control-panel/wwwroot/index.html','dist/control-panel/control-panel-deployment-receipt.json')
    $requiresClosure = [version]$version -ge [version]'3.1.0'
    $cliCount = 0
    $fleetPackage = $version -ceq $fleet.version
    $changedDaemon = $changedPanel = $hasScript = $hasStyle = $false
    foreach ($entry in $Array.EnumerateArray()) {
        $item = Get-Fields $entry @('path','before','after')
        $relative = $item.path.GetString()
        $asset = $relative -cmatch '\Adist/control-panel/wwwroot/assets/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}\.(?:js|css|png|webp|svg|ico)\z'
        $cli = if ($requiresClosure) { $relative -cin $cliPins.Keys } else {
            $relative -cmatch ('\Adesktop-cli/' + $versionPattern + '/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex\.exe\z')
        }
        $fleetFile = $fleetPackage -and $relative -cin $fleet.pins.Keys
        if (($relative -cnotin $fixed -and !$asset -and !$cli -and !$fleetFile) -or !$seen.Add($relative) -or
            ($asset -and $relative -match '/(?:con|prn|aux|nul|com[0-9]|lpt[0-9])\.')) {
            throw 'Duplicate or prohibited update path.'
        }
        $before = $item.before.GetString()
        $after = $item.after.GetString()
        if ($fleetFile -and ($before -cne $fleet.pins[$relative].before -or $after -cne $fleet.pins[$relative].after)) {
            throw 'Invalid pinned fleet component digest or preimage.'
        }
        if ($fleetPackage) {
            if ($relative -ceq 'dist/daemon.mjs') { $changedDaemon = $before -cne $after }
            if ($relative -ceq 'dist/control-panel/CodexImSuiteControlPanel.exe') { $changedPanel = $before -cne $after }
            if ($asset -and $after) {
                if ($relative.EndsWith('.js')) { $hasScript = $true }
                if ($relative.EndsWith('.css')) { $hasStyle = $true }
            }
        }
        if ($cli -and $requiresClosure) {
            $cliCount++
            if ($after -cne $cliPins[$relative] -or ($null -ne $before -and $before -cne $cliPins[$relative])) {
                throw 'Invalid pinned desktop CLI digest or preimage.'
            }
        }
        if (($null -ne $before -and $before -cnotmatch $hashPattern) -or ($null -ne $after -and $after -cnotmatch $hashPattern) -or
            ($null -eq $after -and (!$asset -or $null -eq $before)) -or ($relative -ceq 'dist/daemon.mjs' -and $null -eq $before)) {
            throw 'Invalid before/after digest or prohibited deletion.'
        }
        [ordered]@{path=$relative; before=$before; after=$after}
    }
    if ($cliCount -and $cliCount -ne $cliPins.Count) { throw 'Invalid partial desktop CLI bundle.' }
    if ($fleetPackage -and (!$changedDaemon -or !$changedPanel -or !$hasScript -or !$hasStyle -or
        !$seen.IsSupersetOf([string[]]$fleet.pins.Keys) -or !$seen.IsSupersetOf([string[]]$fixed))) {
        throw 'Fleet upgrade requires the pinned supervisor and speech CLI, changed daemon and complete control panel.'
    }
}

function Assert-UpdateBytes([string]$Root, [string]$Field) {
    foreach ($item in $files) {
        $path = Join-Path $Root $item.path
        if ((Get-SafeHash $path $true) -cne $item[$Field]) { throw "Unexpected $Field bytes for $($item.path)." }
        if ($Field -ceq 'after' -and $item.after -and (Get-Item -LiteralPath $path -Force).Length -eq 0) {
            throw 'Empty update payload.'
        }
    }
}

function Assert-Payload {
    $expected = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    foreach ($item in $files) { if ($item.after) { $null = $expected.Add($item.path) } }
    Assert-SafePath $payload $false | Out-Null
    $queue = [Collections.Generic.Queue[string]]::new()
    $queue.Enqueue($payload)
    $count = 0
    while ($queue.Count) {
        foreach ($entry in [IO.DirectoryInfo]::new($queue.Dequeue()).EnumerateFileSystemInfos()) {
            if ((++$count) -gt 2048 -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                throw 'Excessive or redirected payload.'
            }
            if ($entry -is [IO.DirectoryInfo]) { $queue.Enqueue($entry.FullName); continue }
            if (!$expected.Remove([IO.Path]::GetRelativePath($payload,$entry.FullName).Replace('\','/'))) {
                throw 'Undeclared file in update payload.'
            }
        }
    }
    if ($expected.Count) { throw 'Incomplete update payload.' }
    Assert-UpdateBytes $payload 'after'
}

function Read-UpdateHistory {
    if (!(Assert-SafePath $backup $false $true)) { return }
    $index = 0
    $last = $null
    foreach ($entry in (Get-ChildItem -LiteralPath $backup -Force | Sort-Object Name)) {
        $index++
        if (!$entry.PSIsContainer -or $entry.Name -cne ('attempt-{0:D6}' -f $index) -or
            ($last -and $last.state -notin @('rolled-back','reverted'))) { throw 'Unknown or incomplete prior update history.' }
        Assert-SafePath $entry.FullName $false | Out-Null
        $state = $null
        foreach ($phase in @('started','prepared','applied','reverted','rolling-back','rolled-back')) {
            $path = Join-Path $entry.FullName "$phase.json"
            if (!(Assert-SafePath $path $true $true)) { continue }
            $receipt = Get-Fields (Read-UpdateJson $path) @('schema','version','channel','manifestHash','installRoot','attempt','phase','recordedAt','files')
            if ($receipt.schema.GetString() -cne 'suite-update-receipt/v1' -or $receipt.phase.GetString() -cne $phase -or
                $receipt.manifestHash.GetString() -cne $ExpectedManifestHash -or $receipt.installRoot.GetString() -ine $install -or
                $receipt.attempt.GetString() -cne $entry.Name -or $receipt.version.GetString() -cne $version -or
                $receipt.channel.GetString() -cne $channel -or !$receipt.recordedAt.GetString()) {
                throw 'Backup receipt is not bound to this version and installation.'
            }
            $recorded = @(Get-UpdateFiles $receipt.files)
            if ($recorded.Count -ne $files.Count) { throw 'Inconsistent update receipt.' }
            for ($i=0; $i -lt $files.Count; $i++) {
                foreach ($key in @('path','before','after')) {
                    if ($recorded[$i][$key] -cne $files[$i][$key]) { throw 'Inconsistent update receipt.' }
                }
            }
            $valid = switch ($phase) {
                'started' { !$state }
                'prepared' { $state -eq 'started' }
                'applied' { $state -eq 'prepared' }
                'reverted' { $state -in @('started','prepared') }
                'rolling-back' { $state -in @('prepared','applied') }
                'rolled-back' { $state -eq 'rolling-back' }
            }
            if (!$valid) { throw 'Ambiguous update history.' }
            $state = $phase
        }
        if (!$state) { throw 'Unrecognized update backup directory.' }
        $last = @{root=$entry.FullName; state=$state; number=$index}
    }
    return $last
}

function Write-UpdateReceipt([string]$Phase) {
    Write-NewJson (Join-Path $attempt "$Phase.json") ([ordered]@{
        schema='suite-update-receipt/v1'; version=$version; channel=$channel
        manifestHash=$ExpectedManifestHash; installRoot=$install; attempt=[IO.Path]::GetFileName($attempt)
        phase=$Phase; recordedAt=[DateTimeOffset]::UtcNow.ToString('o'); files=$files
    })
}

function Assert-UpdateBackup {
    if ((Get-SafeHash (Join-Path $attempt 'manifest.json')) -cne $ExpectedManifestHash) { throw 'Update backup manifest changed.' }
    Assert-UpdateBytes (Join-Path $attempt 'before') 'before'
    Assert-UpdateBytes (Join-Path $attempt 'after') 'after'
}

function Save-UpdateBackup {
    if (!(Assert-SafePath $backup $false $true)) {
        [IO.Directory]::CreateDirectory($backup) | Out-Null
        Assert-SafePath $backup $false | Out-Null
    }
    if (Assert-SafePath $attempt $false $true) { throw 'Update backup slot already exists.' }
    New-SafeDirectory $backup $attempt
    Write-UpdateReceipt 'started'
    try {
        Copy-NewFile $manifestPath (Join-Path $attempt 'manifest.json')
        foreach ($field in @('before','after')) {
            $origin = if ($field -eq 'before') { $install } else { $payload }
            $destination = Join-Path $attempt $field
            New-SafeDirectory $attempt $destination
            foreach ($item in $files) {
                if (!$item[$field]) { continue }
                $copy = Join-Path $destination $item.path
                $parent = [IO.Path]::GetDirectoryName($copy)
                New-SafeDirectory $destination $parent
                Copy-NewFile (Join-Path $origin $item.path) $copy
            }
        }
        Assert-UpdateBackup
        Assert-UpdateBytes $install 'before'
        Write-UpdateReceipt 'prepared'
    } catch {
        Write-UpdateReceipt 'reverted'
        throw
    }
}

function Invoke-UpdateTransition([bool]$Rollback, [bool]$Interrupted = $false) {
    $from = if ($Rollback) { 'after' } else { 'before' }
    $to = if ($Rollback) { 'before' } else { 'after' }
    $changes = [Collections.Generic.List[object]]::new()
    # An interrupted transition is recoverable only when every file is one
    # of the two approved versions. Unknown edits remain untouched.
    foreach ($item in $files) {
        $target = Join-Path $install $item.path
        $hash = Get-SafeHash $target $true
        if ($hash -cne $item[$from] -and !($Interrupted -and $hash -ceq $item[$to])) {
            throw "Unknown installation preimage: $($item.path)"
        }
        if ($hash -cne $item[$to]) { $changes.Add($item) }
    }
    if ($Rollback) {
        $changes.Reverse()
        if ($history.state -ne 'rolling-back') { Write-UpdateReceipt 'rolling-back' }
    }
    $touched = [Collections.Generic.List[object]]::new()
    try {
        foreach ($item in $changes) {
            $target = Join-Path $install $item.path
            $source = Join-Path (Join-Path $attempt $to) $item.path
            if ($item[$to]) { New-SafeDirectory $install ([IO.Path]::GetDirectoryName($target)) }
            $touched.Add($item)
            Set-FileFromReview $target $source $item[$from] $item[$to]
        }
        Assert-UpdateBytes $install $to
        Assert-UpdateBackup
        if ($Rollback) { Write-UpdateReceipt 'rolled-back' } else { Write-UpdateReceipt 'applied' }
    } catch {
        $failure = $_
        $incomplete = $false
        $touched.Reverse()
        foreach ($item in $touched) {
            try {
                $target = Join-Path $install $item.path
                if ((Get-SafeHash $target $true) -ceq $item[$from]) { continue }
                $source = Join-Path (Join-Path $attempt $from) $item.path
                Set-FileFromReview $target $source $item[$to] $item[$from]
            } catch { $incomplete = $true }
        }
        if ($incomplete) { throw 'Update restoration incomplete; retain this backup and inspect before restarting.' }
        if (!$Interrupted) { Assert-UpdateBytes $install $from }
        if (!$Rollback) { Write-UpdateReceipt 'reverted' }
        throw $failure
    }
}

# Offline verification/rollback uses only the original, still pinned package
# manifest and immutable backup copies. The source may already be unavailable.
if ($offline) {
    $latest = Get-ChildItem -LiteralPath $backup -Force | Sort-Object Name | Select-Object -Last 1
    if (!$latest -or $latest.Name -cnotmatch '\Aattempt-[0-9]{6}\z') { throw 'No update backup.' }
    $manifestPath = Join-Path $latest.FullName 'manifest.json'
} else {
    $manifestPath = Join-Path $package 'manifest.json'
    $payload = Join-Path $package 'payload'
}
$manifest = Get-Fields (Read-UpdateJson $manifestPath $ExpectedManifestHash) @('schema','version','channel','notes','files')
$version = $manifest.version.GetString()
$channel = $manifest.channel.GetString()
$notes = $manifest.notes.GetString()
if ($manifest.schema.GetString() -cne 'suite-update/v1' -or $version -cnotmatch ('\A' + $versionPattern + '\z') -or
    $channel -cnotin @('preview','stable') -or !$notes -or $notes.Length -gt 8192 -or $notes.Contains([char]0)) {
    throw 'Invalid suite update identity.'
}
$files = @(Get-UpdateFiles $manifest.files)
$history = Read-UpdateHistory
if (!$offline) {
    if ($history -and $history.state -notin @('rolled-back','reverted')) { throw 'The existing attempt is already installed or needs recovery.' }
    Assert-Payload
    Assert-UpdateBytes $install 'before'
    if ($Action -eq 'Apply') {
        $attempt = Join-Path $backup ('attempt-{0:D6}' -f (1 + [int]$history.number))
        Save-UpdateBackup
        Invoke-UpdateTransition $false
    }
} else {
    $attempt = $history.root
    Assert-UpdateBackup
    switch ($Action) {
        'Verify' {
            if ($history.state -ne 'applied') { throw 'No completed installation receipt.' }
            Assert-UpdateBytes $install 'after'
        }
        'VerifyRollback' {
            if ($history.state -ne 'rolled-back') { throw 'No completed rollback receipt.' }
            Assert-UpdateBytes $install 'before'
        }
        'Rollback' {
            if ($history.state -notin @('applied','prepared','rolling-back')) { throw 'No rollback-eligible installation.' }
            Invoke-UpdateTransition $true ($history.state -ne 'applied')
        }
    }
}
