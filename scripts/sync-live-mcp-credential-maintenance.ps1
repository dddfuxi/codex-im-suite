#requires -Version 7.0
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('prepare','check','apply','verify','rollback')][string]$Action,
    [Parameter(Mandatory)][string]$StageRoot,
    [string]$ExpectedPlanHash
)

$ErrorActionPreference = 'Stop'
$utf8 = [Text.UTF8Encoding]::new($false, $true)
$OutputEncoding = $utf8
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8
$stageRoot = [IO.Path]::GetFullPath($StageRoot)
$workspaceStageParent = [IO.Path]::GetFullPath((Join-Path ([IO.Path]::GetDirectoryName($PSScriptRoot)) 'tmp'))
if (!$stageRoot.StartsWith($workspaceStageParent.TrimEnd('\','/') + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Deployment stage must be a reviewed subdirectory of the repository tmp directory.'
}
$userProfileDir = [Environment]::GetFolderPath('UserProfile')
$runtimeRoot = Join-Path $userProfileDir '.codex/skills/claude-to-im'
$coreRoot = Join-Path $userProfileDir '.codex/skills/claude-to-im-core'
$stateRoot = Join-Path $userProfileDir '.claude-to-im'
$planRoot = $stageRoot
$candidateRoot = Join-Path $planRoot 'candidate'
$backupRoot = Join-Path $planRoot 'before'
$planPath = Join-Path $planRoot 'plan.json'
$receiptPath = Join-Path $planRoot 'deployment-receipt.json'
$rollbackReceiptPath = Join-Path $planRoot 'rollback-receipt.json'
$lockPath = Join-Path $planRoot 'deployment.lock'
$targetPaths = @(
    'dist/mcp-credential-maintenance-host.mjs',
    'dist/mcp-credential-status-cli.mjs',
    'dist/mcp-credential-set-cli.mjs',
    'scripts/launch-tapd-mcp.ps1',
    'dist/daemon.mjs'
)
$protectedPaths = [ordered]@{
    'runtime-release-marker' = Join-Path $runtimeRoot '.suite-release.json'
    'core-release-marker' = Join-Path $coreRoot '.suite-release.json'
    'installed-tapd-manifest' = Join-Path $runtimeRoot 'mcp.d/tapd-mcp.json'
    'installed-daemon-lifecycle' = Join-Path $runtimeRoot 'scripts/daemon.ps1'
    'installed-windows-supervisor' = Join-Path $runtimeRoot 'scripts/supervisor-windows.ps1'
    'installed-workflow-drain' = Join-Path $runtimeRoot 'scripts/workflow-drain.ps1'
    'installed-control-panel' = Join-Path $runtimeRoot 'dist/control-panel/CodexImSuiteControlPanel.exe'
    'config' = Join-Path $stateRoot 'config.env'
    'permissions' = Join-Path $stateRoot 'data/permissions.json'
    'user-tapd-override' = Join-Path $stateRoot 'extensions/manifests/mcp.d/tapd-mcp.json'
    'workflow-ledger' = Join-Path $stateRoot 'runtime/workflow-runs.json'
    'workflow-lifecycle-audit' = Join-Path $stateRoot 'runtime/workflow-lifecycle-audit.jsonl'
}

. (Join-Path $PSScriptRoot 'live-reviewed-deployment.ps1')

function Assert-ProtectedContents([object]$Plan, [bool]$AfterStartup = $false) {
    foreach ($key in $protectedPaths.Keys) {
        # These are Bridge-owned ledgers and may legitimately change after the next start.
        if ($AfterStartup -and $key -in @('workflow-ledger','workflow-lifecycle-audit')) { continue }
        if ((Get-SafeHash $protectedPaths[$key] $true) -cne $Plan.protected[$key]) { throw "Protected state changed: $key" }
    }
}

function Get-ReviewedPlan {
    if ($ExpectedPlanHash -notmatch '^[a-f0-9]{64}$' -or (Get-SafeHash $planPath) -ne $ExpectedPlanHash) { throw 'The reviewed deployment plan SHA-256 does not match.' }
    $plan = ConvertFrom-Json -InputObject (Read-SafeText $planPath 24576) -AsHashtable -Depth 16
    if ($plan.schema -cne 'cti-mcp-credential-live-deploy/v1' -or $plan.runtimeRoot -cne $runtimeRoot -or $plan.stateRoot -cne $stateRoot -or
        $plan.coreRoot -cne $coreRoot -or $plan.targets.Count -ne $targetPaths.Count -or $plan.protected.Count -ne $protectedPaths.Count) { throw 'Deployment plan does not match the fixed update scope.' }
    for ($i = 0; $i -lt $targetPaths.Count; $i++) {
        $item = $plan.targets[$i]
        if ($item.relative -cne $targetPaths[$i] -or $item.after -cnotmatch '^[a-f0-9]{64}$' -or
            ($null -ne $item.before -and $item.before -cnotmatch '^[a-f0-9]{64}$')) { throw 'Deployment target or checksum is invalid.' }
        if ((Get-SafeHash (Join-Path $candidateRoot $item.relative)) -cne $item.after -or
            (Get-SafeHash (Join-Path $backupRoot $item.relative) $true) -cne $item.before) { throw 'Candidate or backup bytes do not match the reviewed plan.' }
    }
    foreach ($key in $protectedPaths.Keys) {
        if (!$plan.protected.Contains($key) -or ($null -ne $plan.protected[$key] -and $plan.protected[$key] -cnotmatch '^[a-f0-9]{64}$')) { throw 'Deployment plan has invalid protected-state metadata.' }
    }
    return $plan
}

function Assert-TargetSet([object]$Plan, [string]$Phase) {
    foreach ($item in $Plan.targets) {
        $actual = Get-SafeHash (Join-Path $runtimeRoot $item.relative) $true
        if ($actual -cne $item[$Phase]) { throw ('Deployment target changed: ' + $item.relative) }
    }
}


function Invoke-PreparedPlan([object]$Plan, [bool]$Rollback) {
    $from = if ($Rollback) { 'after' } else { 'before' }
    $to = if ($Rollback) { 'before' } else { 'after' }
    $forwardSource = if ($Rollback) { $backupRoot } else { $candidateRoot }
    $reverseSource = if ($Rollback) { $candidateRoot } else { $backupRoot }
    Assert-BridgeStopped
    Assert-ProtectedContents $Plan $Rollback
    Assert-TargetSet $Plan $from
    $changed = [Collections.Generic.List[object]]::new()
    $items = @($Plan.targets)
    if ($Rollback) { [array]::Reverse($items) }
    try {
        foreach ($item in $items) {
            $changed.Add($item)
            Set-FileFromReview (Join-Path $runtimeRoot $item.relative) (Join-Path $forwardSource $item.relative) $item[$from] $item[$to]
        }
        Assert-BridgeStopped
        Assert-TargetSet $Plan $to
        Assert-ProtectedContents $Plan $Rollback
        Assert-FreshInstalledDaemon
        $recordPath = if ($Rollback) { $rollbackReceiptPath } else { $receiptPath }
        Write-NewJson $recordPath ([ordered]@{ schema='cti-mcp-credential-live-deploy-receipt/v1'; planHash=(Get-SafeHash $planPath); state=$to; recordedAt=[DateTimeOffset]::UtcNow.ToString('o'); targets=$Plan.targets; protected=$Plan.protected })
    } catch {
        $original = $_
        # Never change files underneath a process that raced the transaction.
        try { Assert-BridgeStopped } catch { throw 'Deployment interrupted; inspect the retained backups and stopped-state guard before restoring.' }
        $failed = [Collections.Generic.List[string]]::new()
        for ($i = $changed.Count - 1; $i -ge 0; $i--) {
            $item = $changed[$i]
            $target = Join-Path $runtimeRoot $item.relative
            try {
                if ((Get-SafeHash $target $true) -cne $item[$from]) {
                    Set-FileFromReview $target (Join-Path $reverseSource $item.relative) $item[$to] $item[$from]
                }
            } catch { $failed.Add($item.relative) }
        }
        if ($failed.Count) { throw ('Deployment restoration needs attention; backups retained for: ' + ($failed -join ', ')) }
        throw $original
    }
}

Assert-SafePath $planRoot $false | Out-Null
Assert-SafePath $runtimeRoot $false | Out-Null
Assert-SafePath $coreRoot $false | Out-Null
Assert-SafePath $stateRoot $false | Out-Null
if (Assert-SafePath $lockPath $true $true) { throw 'Deployment lock exists; inspect it before proceeding.' }
$lock = [IO.File]::Open($lockPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
$lockIdentity = [Guid]::NewGuid().ToString('N')
try {
    $lock.Write($utf8.GetBytes($lockIdentity)); $lock.Flush($true)
    if ($Action -eq 'prepare') {
        Assert-BridgeStopped
        if ((Assert-SafePath $planPath $true $true) -or (Assert-SafePath $backupRoot $false $true)) { throw 'The stage already contains a plan or backups; use a fresh staging directory.' }
        $targets = foreach ($relative in $targetPaths) {
            $source = Join-Path $candidateRoot $relative
            $target = Join-Path $runtimeRoot $relative
            Assert-SafePath ([IO.Path]::GetDirectoryName($target)) $false | Out-Null
            $after = Get-SafeHash $source
            if ((Get-Item -LiteralPath $source -Force).Length -le 0) { throw "Candidate is empty: $relative" }
            $before = Get-SafeHash $target $true
            if ($null -ne $before) {
                $backup = Join-Path $backupRoot $relative
                New-SafeDirectory $planRoot ([IO.Path]::GetDirectoryName($backup))
                Copy-NewFile $target $backup
                if ((Get-SafeHash $backup) -cne $before -or (Get-SafeHash $target) -cne $before) { throw 'Could not verify target preimage.' }
            }
            [ordered]@{ relative=$relative; before=$before; after=$after }
        }
        $protected = [ordered]@{}
        foreach ($key in $protectedPaths.Keys) { $protected[$key] = Get-SafeHash $protectedPaths[$key] $true }
        Write-NewJson $planPath ([ordered]@{ schema='cti-mcp-credential-live-deploy/v1'; recordedAt=[DateTimeOffset]::UtcNow.ToString('o'); runtimeRoot=$runtimeRoot; coreRoot=$coreRoot; stateRoot=$stateRoot; targets=@($targets); protected=$protected })
    } else {
        $plan = Get-ReviewedPlan
        switch ($Action) {
            'check' { Assert-BridgeStopped; Assert-TargetSet $plan 'before'; Assert-ProtectedContents $plan }
            'apply' { Invoke-PreparedPlan $plan $false }
            'verify' { Assert-TargetSet $plan 'after'; Assert-ProtectedContents $plan $true }
            'rollback' { Invoke-PreparedPlan $plan $true }
        }
    }
    [pscustomobject]@{ action=$Action; plan=$planPath; planHash=(Get-SafeHash $planPath); fixedTargets=$targetPaths.Count; protected=$protectedPaths.Count }
} finally {
    $lock.Dispose()
    if ((Read-SafeText $lockPath 64 $true) -ceq $lockIdentity) { [IO.File]::Delete($lockPath) }
}
