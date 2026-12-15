# Shared only by pinned single-daemon release entries. No caller-provided
# file list, install root or approved digest. All use the same deployment mutex.
if ($MyInvocation.InvocationName -ne '.' -or $deploymentId -cnotin @('execution-recovery','desktop-dispatch','sdk-card') -or
    $MyInvocation.ScriptName -ine (Join-Path $PSScriptRoot "sync-live-$deploymentId.ps1")) {
    throw 'Use the dedicated reviewed deployment entry.'
}
$runtimeRoot = Join-Path $profileDir '.codex/skills/claude-to-im'
$coreRoot = Join-Path $profileDir '.codex/skills/claude-to-im-core'
$stateRoot = Join-Path $profileDir '.claude-to-im'
if ($env:CTI_HOME -and (![IO.Path]::IsPathFullyQualified($env:CTI_HOME) -or [IO.Path]::GetFullPath($env:CTI_HOME).TrimEnd('\','/') -ine $stateRoot)) {
    throw 'This reviewed update is only valid for the installed default CTI_HOME.'
}
$tmpRoot = [IO.Path]::GetFullPath((Join-Path (Split-Path $PSScriptRoot -Parent) 'tmp')).TrimEnd('\','/')
$stage = [IO.Path]::GetFullPath($StageRoot).TrimEnd('\','/')
if (!$stage.StartsWith($tmpRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase) -or
    $stage.Substring($tmpRoot.Length + 1) -cnotmatch '^[A-Za-z0-9_.-]+([/\\][A-Za-z0-9_.-]+)*$') {
    throw 'Reviewed deployment requires a private subdirectory of suite tmp.'
}
$relative = 'dist/daemon.mjs'
$target = Join-Path $runtimeRoot $relative
$candidate = Join-Path $stage "candidate/$relative"
$backup = Join-Path $stage "before/$relative"
$planPath = Join-Path $stage 'plan.json'
$receiptPath = Join-Path $stage "$deploymentId-deployment-receipt.json"
$rollbackPath = Join-Path $stage "$deploymentId-rollback-receipt.json"
$lockPath = Join-Path $stage 'deployment.lock'
$schema = "cti-$deploymentId-deploy/v1"
$protectedPaths = [ordered]@{
    'runtime-release-marker' = Join-Path $runtimeRoot '.suite-release.json'
    'core-release-marker' = Join-Path $coreRoot '.suite-release.json'
    'installed-daemon-lifecycle' = Join-Path $runtimeRoot 'scripts/daemon.ps1'
    'installed-windows-supervisor' = Join-Path $runtimeRoot 'scripts/supervisor-windows.ps1'
    'installed-workflow-drain' = Join-Path $runtimeRoot 'scripts/workflow-drain.ps1'
    'installed-scheduled-cli' = Join-Path $runtimeRoot 'dist/scheduled-task-cli.mjs'
    'installed-maintenance-host' = Join-Path $runtimeRoot 'dist/mcp-credential-maintenance-host.mjs'
    'config' = Join-Path $stateRoot 'config.env'
    'permissions' = Join-Path $stateRoot 'data/permissions.json'
    'workflow-ledger' = Join-Path $stateRoot 'runtime/workflow-runs.json'
}
function Get-FixedSnapshot {
    $snapshot = [ordered]@{}
    foreach ($name in $protectedPaths.Keys) {
        if ($name -cne 'workflow-ledger') { $snapshot[$name] = Get-SafeHash $protectedPaths[$name] }
    }
    return $snapshot
}

function Assert-Checksums([object]$Expected, [object]$Actual) {
    if ($Expected -isnot [Collections.IDictionary] -or $Expected.Count -ne $Actual.Count) { throw 'Protected set is invalid.' }
    foreach ($name in $Actual.Keys) {
        if (!$Expected.Contains($name) -or $Expected[$name] -isnot [string] -or $Expected[$name] -cne $Actual[$name]) {
            throw "Protected bytes changed: $name"
        }
    }
}

function Get-DirectoryDigest([string]$Directory) {
    if (!(Assert-SafePath $Directory $false $true)) { return 'absent' }
    $queue = [Collections.Generic.Queue[IO.DirectoryInfo]]::new()
    $queue.Enqueue([IO.DirectoryInfo]::new($Directory))
    $rows = [Collections.Generic.List[string]]::new()
    while ($queue.Count) {
        foreach ($entry in $queue.Dequeue().EnumerateFileSystemInfos()) {
            if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Redirected state entry; no deployment.' }
            if ($entry -is [IO.DirectoryInfo]) { $queue.Enqueue($entry); continue }
            if ($entry.LinkType) { throw 'Linked state entry; no deployment.' }
            $stream = $entry.OpenRead()
            try { $digest = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($stream)) }
            finally { $stream.Dispose() }
            $rows.Add([IO.Path]::GetRelativePath($Directory,$entry.FullName) + ':' + $digest)
        }
    }
    $rows.Sort([StringComparer]::Ordinal)
    $bytes = $utf8.GetBytes(($rows -join [char]0))
    return ([string]$rows.Count + ':' + [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes)).ToLowerInvariant())
}

function Get-StoppedSnapshot {
    # Capture a new pair at each stopped transition. A legitimate new chat or schedule
    # between Prepare and Apply, or after a restart, must never be overwritten from a backup.
    $snapshot = [ordered]@{}
    foreach ($file in @('data/sessions.json','data/bindings.json','data/memory-profiles.json','data/feishu-oauth-tokens.json',
        'runtime/workflow-runs.json','runtime/workflow-lifecycle-audit.jsonl','runtime/feishu-oauth-states.json','runtime/feishu-continuations.json')) {
        $value = Get-SafeHash (Join-Path $stateRoot $file) $true
        $snapshot[$file] = if ($value) { $value } else { 'absent' }
    }
    foreach ($directory in @('data/scheduled-tasks','data/messages','data/message-archives','secrets/mcp-credentials','runtime/workflow-delivery')) {
        $snapshot[$directory] = Get-DirectoryDigest (Join-Path $stateRoot $directory)
    }
    if ($deploymentId -cin @('desktop-dispatch','sdk-card')) {
        $binding = Get-SafeHash (Join-Path $stateRoot 'feishu-desktop-dispatch.json') $true
        $snapshot['feishu-desktop-dispatch.json'] = if ($binding) { $binding } else { 'absent' }
        $snapshot['feishu-desktop-dispatch'] = Get-DirectoryDigest (Join-Path $stateRoot 'feishu-desktop-dispatch')
    }
    return $snapshot
}

function Assert-Idle {
    Assert-BridgeStopped
    $workflow = Read-SafeText $protectedPaths['workflow-ledger'] (16 * 1024 * 1024)
    $ledger = ConvertFrom-Json -InputObject $workflow -AsHashtable -Depth 60
    if ($ledger.protocol -cne 'workflow-runtime/v1' -or $ledger.runs -isnot [array]) { throw 'Unverified workflow ledger.' }
    $states = Join-Path $stateRoot 'data/scheduled-tasks/states'
    Assert-SafePath $states $false | Out-Null
    foreach ($item in Get-ChildItem -LiteralPath $states -Force -Filter '*.json') {
        $state = ConvertFrom-Json -InputObject (Read-SafeText $item.FullName 131072) -AsHashtable -Depth 16
        if ($state -isnot [Collections.IDictionary] -or $state.taskId -cne $item.BaseName -or
            $state.version -lt 1 -or $state.queuedRunId -or $state.runningRunId -or $state.runningLeaseUntil) {
            throw 'A scheduled task is active or its state is unverified.'
        }
    }
}

function Get-Plan {
    if ($ExpectedPlanHash -notmatch '^[a-f0-9]{64}$' -or (Get-SafeHash $planPath) -ine $ExpectedPlanHash) {
        throw 'Reviewed plan hash is missing or does not match.'
    }
    $plan = ConvertFrom-Json -InputObject (Read-SafeText $planPath 24576) -AsHashtable -Depth 12
    if ($plan -isnot [Collections.IDictionary] -or $plan.schema -cne $schema -or $plan.target -cne $relative -or
        $plan.runtimeRoot -cne $runtimeRoot -or $plan.stateRoot -cne $stateRoot -or $plan.stage -cne $stage -or
        $plan.before -cne $approvedBefore -or $plan.after -cne $approvedAfter -or (Get-SafeHash $planPath) -ine $ExpectedPlanHash) {
        throw 'Plan does not match the fixed deployment scope.'
    }
    if ((Get-SafeHash $candidate) -cne $approvedAfter -or (Get-SafeHash $backup) -cne $approvedBefore) {
        throw 'Reviewed candidate or backup changed.'
    }
    if ($deploymentId -ceq 'desktop-dispatch' -and $plan.scopeHash -cne (Get-DesktopDispatchScopeHash $backup)) {
        throw 'Desktop dispatch scope changed after review.'
    }
    Assert-Checksums $plan.protected (Get-FixedSnapshot)
    return $plan
}

function Assert-Installed([string]$Expected) {
    if ((Get-SafeHash $target) -cne $Expected) { throw 'Installed daemon is not the expected reviewed version.' }
}

function Assert-Receipt([string]$Path, [string]$Hash) {
    $receipt = ConvertFrom-Json -InputObject (Read-SafeText $Path 24576) -AsHashtable -Depth 12
    if ($receipt.schema -cne "cti-$deploymentId-receipt/v1" -or $receipt.planHash -ine $ExpectedPlanHash -or
        $receipt.installed -cne $Hash -or $receipt.target -cne $relative) { throw 'Deployment receipt is not bound to this plan.' }
}

function Invoke-Transition([bool]$Rollback) {
    $from = if ($Rollback) { $approvedAfter } else { $approvedBefore }
    $to = if ($Rollback) { $approvedBefore } else { $approvedAfter }
    $source = if ($Rollback) { $backup } else { $candidate }
    $reverse = if ($Rollback) { $candidate } else { $backup }
    $receipt = if ($Rollback) { $rollbackPath } else { $receiptPath }
    if (Assert-SafePath $receipt $true $true) { throw 'This transition already has a receipt.' }
    if ($Rollback -and (Assert-SafePath $receiptPath $true $true)) { Assert-Receipt $receiptPath $approvedAfter }
    Assert-Idle
    Assert-Installed $from
    $stopped = Get-StoppedSnapshot
    $plan = Get-Plan
    Assert-Idle
    try {
        Set-FileFromReview $target $source $from $to
        Assert-Installed $to
        Assert-FreshInstalledDaemon
        Assert-Checksums $plan.protected (Get-FixedSnapshot)
        $after = Get-StoppedSnapshot
        Assert-Checksums $stopped $after
        Assert-Idle
        Assert-Installed $to
        Write-NewJson $receipt ([ordered]@{
            schema="cti-$deploymentId-receipt/v1"; planHash=$ExpectedPlanHash.ToLowerInvariant()
            target=$relative; previous=$from; installed=$to; recordedAt=[DateTimeOffset]::UtcNow.ToString('o')
            protected=$plan.protected; stoppedBefore=$stopped; stoppedAfter=$after
        })
    } catch {
        $failed = $_
        Assert-BridgeStopped
        if ((Get-SafeHash $target) -ceq $to) { Set-FileFromReview $target $reverse $to $from }
        Assert-Installed $from
        throw $failed
    }
}

Assert-SafePath $stage $false | Out-Null
if (Assert-SafePath $lockPath $true $true) { throw 'Unresolved deployment lock; inspect it before proceeding.' }
$mutex = [Threading.Mutex]::new($false,'Local\CodexImSuiteExecutionRecovery')
$acquired = $false
try {
    $acquired = $mutex.WaitOne(0)
    if (!$acquired) { throw 'Another reviewed daemon deployment is active.' }
    $lock = [IO.File]::Open($lockPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    $identity = [Guid]::NewGuid().ToString('N')
    try {
        $lock.Write($utf8.GetBytes($identity)); $lock.Flush($true)
        if ($Action -eq 'Prepare') {
            if ($ExpectedPlanHash -or (Assert-SafePath $planPath $true $true) -or (Assert-SafePath (Join-Path $stage 'before') $false $true)) {
                throw 'Prepare requires a fresh reviewed stage without a plan or backup.'
            }
            Assert-Installed $approvedBefore
            if ((Get-SafeHash $candidate) -cne $approvedAfter) { throw 'Candidate is not the reviewed daemon build.' }
            $protected = Get-FixedSnapshot
            $scope = if ($deploymentId -ceq 'desktop-dispatch') { Get-DesktopDispatchScopeHash $target }
            New-SafeDirectory $stage (Split-Path $backup -Parent)
            Copy-NewFile $target $backup
            Assert-Installed $approvedBefore
            if ((Get-SafeHash $backup) -cne $approvedBefore) { throw 'Backup preimage changed.' }
            $preparedPlan = [ordered]@{
                schema=$schema; target=$relative; runtimeRoot=$runtimeRoot; stateRoot=$stateRoot; stage=$stage
                before=$approvedBefore; after=$approvedAfter; protected=$protected; recordedAt=[DateTimeOffset]::UtcNow.ToString('o')
            }
            if ($deploymentId -ceq 'desktop-dispatch') { $preparedPlan.scopeHash = $scope }
            Write-NewJson $planPath $preparedPlan
        } else {
            $null = Get-Plan
            switch ($Action) {
                'Check' { Assert-Installed $approvedBefore }
                'Apply' { Invoke-Transition $false }
                'Rollback' { Invoke-Transition $true }
                'Verify' {
                    if (Assert-SafePath $rollbackPath $true $true) {
                        Assert-Receipt $rollbackPath $approvedBefore
                        Assert-Installed $approvedBefore
                    } else {
                        Assert-Receipt $receiptPath $approvedAfter
                        Assert-Installed $approvedAfter
                    }
                    Assert-FreshInstalledDaemon
                }
            }
        }
        [pscustomobject]@{ action=$Action; plan=$planPath; planHash=Get-SafeHash $planPath; fixedTargets=1; installed=Get-SafeHash $target }
    } finally {
        $lock.Dispose()
        if ((Read-SafeText $lockPath 64 $true) -ceq $identity) { [IO.File]::Delete($lockPath) }
    }
} finally {
    if ($acquired) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
