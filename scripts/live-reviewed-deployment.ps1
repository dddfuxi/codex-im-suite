# Shared file, process and atomic replacement primitives. The caller owns the fixed
# target list, allowed hashes, receipts and the decision to permit a mutation.
function Assert-SafePath([string]$Path, [bool]$LeafFile, [bool]$AllowMissing = $false) {
    $full = [IO.Path]::GetFullPath($Path)
    $root = [IO.Path]::GetPathRoot($full)
    if ([string]::IsNullOrEmpty($root) -or $root.StartsWith('\\')) { throw 'Deployment supports plain local file paths only.' }
    $rootItem = Get-Item -LiteralPath $root -Force
    if (!$rootItem.PSIsContainer -or ($rootItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Deployment root is not a plain local directory.' }
    $parts = $full.Substring($root.Length).Split([char[]]@('/', '\'), [StringSplitOptions]::RemoveEmptyEntries)
    $current = $root
    for ($i = 0; $i -lt $parts.Count; $i++) {
        $current = Join-Path $current $parts[$i]
        try { $item = Get-Item -LiteralPath $current -Force -ErrorAction Stop }
        catch [Management.Automation.ItemNotFoundException] {
            if ($AllowMissing) { return $false }
            throw 'Deployment path does not exist.'
        }
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Deployment path contains a reparse point.' }
        if ($i -eq ($parts.Count - 1) -and $LeafFile) {
            if ($item.PSIsContainer -or $item.LinkType) { throw 'Deployment file is linked or is not a regular file.' }
        } elseif (!$item.PSIsContainer) { throw 'Deployment path contains a non-directory ancestor.' }
    }
    return $true
}

function Get-SafeHash([string]$Path, [bool]$AllowMissing = $false) {
    if (-not (Assert-SafePath $Path $true $AllowMissing)) { return $null }
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function New-SafeDirectory([string]$Within, [string]$Path) {
    $base = [IO.Path]::GetFullPath($Within).TrimEnd('\','/')
    $full = [IO.Path]::GetFullPath($Path)
    if (-not $full.StartsWith($base + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) { throw 'Backup directory escapes the staging directory.' }
    Assert-SafePath $base $false | Out-Null
    if (Assert-SafePath $full $false $true) { return }
    [IO.Directory]::CreateDirectory($full) | Out-Null
    Assert-SafePath $full $false | Out-Null
}

function Copy-NewFile([string]$Source, [string]$Destination) {
    Assert-SafePath $Source $true | Out-Null
    Assert-SafePath ([IO.Path]::GetDirectoryName($Destination)) $false | Out-Null
    if (Assert-SafePath $Destination $true $true) { throw 'A new deployment file already exists.' }
    $sourceStream = [IO.File]::Open($Source, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
    try {
        $targetStream = [IO.FileStream]::new($Destination, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None, 65536, [IO.FileOptions]::WriteThrough)
        try { $sourceStream.CopyTo($targetStream); $targetStream.Flush($true) }
        finally { $targetStream.Dispose() }
    } finally { $sourceStream.Dispose() }
}

function Write-NewJson([string]$Path, [object]$Value) {
    $parent = [IO.Path]::GetDirectoryName($Path)
    Assert-SafePath $parent $false | Out-Null
    if (Assert-SafePath $Path $true $true) { throw 'Deployment record already exists.' }
    $bytes = $utf8.GetBytes(($Value | ConvertTo-Json -Depth 12) + "`n")
    $tempRecord = Join-Path $parent ('.cti-credential-record-' + [Guid]::NewGuid().ToString('N') + '.tmp')
    try {
        $stream = [IO.FileStream]::new($tempRecord, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None, 4096, [IO.FileOptions]::WriteThrough)
        try { $stream.Write($bytes); $stream.Flush($true) }
        finally { $stream.Dispose() }
        Assert-SafePath $tempRecord $true | Out-Null
        [IO.File]::Move($tempRecord, $Path)
    } finally {
        if (Assert-SafePath $tempRecord $true $true) { [IO.File]::Delete($tempRecord) }
    }
}

function Read-SafeText([string]$Path, [int64]$MaxBytes, [bool]$AllowMissing = $false) {
    if (-not (Assert-SafePath $Path $true $AllowMissing)) { return $null }
    if ((Get-Item -LiteralPath $Path -Force).Length -gt $MaxBytes) { throw 'Deployment state exceeds its read limit.' }
    return [IO.File]::ReadAllText($Path, $utf8)
}

function Test-LivePid([object]$RecordedPid) {
    if ($null -eq $RecordedPid -or [string]$RecordedPid -eq '') { return $false }
    $value = 0
    if (![int]::TryParse(([string]$RecordedPid).Trim(), [ref]$value) -or $value -le 0) { throw 'A recorded Bridge PID is invalid; leaving live files unchanged.' }
    try { [Diagnostics.Process]::GetProcessById($value).Dispose(); return $true }
    catch [ArgumentException] { return $false }
}

function Assert-BridgeStopped {
    foreach ($name in @('bridge.pid','bridge-supervisor.pid')) {
        $recorded = Read-SafeText (Join-Path $stateRoot "runtime/$name") 128 $true
        if (Test-LivePid $recorded) { throw 'A recorded Bridge or supervisor PID is live.' }
    }
    $status = Read-SafeText (Join-Path $stateRoot 'runtime/status.json') 32768 $true
    if ($status) {
        $parsed = ConvertFrom-Json -InputObject $status -AsHashtable -Depth 16
        if ($parsed -isnot [System.Collections.IDictionary]) { throw 'Bridge status is invalid.' }
        if (Test-LivePid $parsed.pid) { throw 'The Bridge status PID is live.' }
        if ($parsed.running -eq $true -and $null -eq $parsed.pid) { throw 'Running Bridge status has no verifiable PID.' }
    }
    $workflow = Read-SafeText $protectedPaths['workflow-ledger'] (16 * 1024 * 1024) $true
    if ($workflow) {
        $parsed = ConvertFrom-Json -InputObject $workflow -AsHashtable -Depth 60
        if ($parsed -isnot [System.Collections.IDictionary] -or $parsed.runs -isnot [array]) { throw 'Workflow ledger cannot be verified.' }
        foreach ($operation in $parsed.runs) {
            if ($operation.status -cnotin @('running','retrying','succeeded','failed','cancelled','retry_pending')) { throw 'Workflow ledger has an unverified run status.' }
            if ($operation.status -cin @('running','retrying')) { throw 'Workflow execution is still active.' }
        }
    }
    $svc = Get-CimInstance -ClassName Win32_Service -Filter "Name='ClaudeToIMBridge'" -ErrorAction Stop
    if ($svc -and $svc.State -ne 'Stopped') { throw 'Bridge Windows service is not stopped.' }
    $installedDaemon = [IO.Path]::GetFullPath((Join-Path $runtimeRoot 'dist/daemon.mjs'))
    $installedSupervisor = [IO.Path]::GetFullPath($protectedPaths['installed-windows-supervisor'])
    foreach ($proc in Get-CimInstance -ClassName Win32_Process -Filter "Name='node.exe' OR Name='powershell.exe' OR Name='pwsh.exe'" -ErrorAction Stop) {
        $line = [string]$proc.CommandLine
        if (!$line) { continue }
        if ($line.Replace('/','\').Contains($installedDaemon, [StringComparison]::OrdinalIgnoreCase) -or
            $line.Replace('/','\').Contains($installedSupervisor, [StringComparison]::OrdinalIgnoreCase)) { throw 'An installed Bridge process is still running.' }
        $encoded = [regex]::Match($line, '(?i)(?:^|\s)-EncodedCommand\s+"?([a-z0-9+/=]+)')
        if ($encoded.Success -and $encoded.Groups[1].Length -le 32768) {
            $decoded = $null
            try { $decoded = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($encoded.Groups[1].Value)) } catch [FormatException] {}
            if ($decoded -and $decoded.Replace('/','\').Contains($installedSupervisor, [StringComparison]::OrdinalIgnoreCase)) { throw 'An installed encoded Bridge supervisor is still running.' }
        }
    }
}

function Set-FileFromReview([string]$Target, [string]$Source, [object]$CurrentHash, [object]$NewHash) {
    if ((Get-SafeHash $Target $true) -cne $CurrentHash) { throw 'Deployment target changed concurrently before replacement.' }
    if ($CurrentHash -ceq $NewHash) { return }
    if ($null -eq $NewHash) {
        # A missing predecessor is rolled back by removing only the exact reviewed installed file.
        [IO.File]::Delete($Target)
    } else {
        if ((Get-SafeHash $Source) -cne $NewHash) { throw 'Input for atomic replacement changed.' }
        $parent = [IO.Path]::GetDirectoryName($Target)
        $temp = Join-Path $parent ('.cti-credential-deploy-' + [Guid]::NewGuid().ToString('N') + '.tmp')
        try {
            Copy-NewFile $Source $temp
            if ((Get-SafeHash $temp) -cne $NewHash -or (Get-SafeHash $Target $true) -cne $CurrentHash) { throw 'Deployment preimage or staged copy changed.' }
            if ($null -eq $CurrentHash) { [IO.File]::Move($temp, $Target) }
            else { [IO.File]::Replace($temp, $Target, [NullString]::Value, $true) }
        } finally {
            if (Assert-SafePath $temp $true $true) { [IO.File]::Delete($temp) }
        }
    }
    if ((Get-SafeHash $Target $true) -cne $NewHash) { throw 'Deployment file failed its post-write hash check.' }
}

function Assert-FreshInstalledDaemon {
    # The existing launcher would otherwise rebuild the entire installed daemon.
    $sourceDir = Join-Path $runtimeRoot 'src'
    if (Assert-SafePath $sourceDir $false $true) {
        $installed = Get-Item -LiteralPath (Join-Path $runtimeRoot 'dist/daemon.mjs') -Force
        $newerSource = Get-ChildItem -LiteralPath $sourceDir -File -Filter '*.ts' -Recurse | Where-Object LastWriteTimeUtc -gt $installed.LastWriteTimeUtc | Select-Object -First 1
        if ($newerSource) { throw 'Supervisor would rebuild from installed source; refusing to start this candidate.' }
    }
}
