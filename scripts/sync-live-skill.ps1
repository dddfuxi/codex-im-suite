param(
    [switch]$SuiteUpdateOnly,
    [ValidateSet('Status','Publish','Check','Apply','Idle','Rollback','Cancel','Preview','Stable','AutoOn','AutoOff','Verify','Open')][string]$SuiteUpdateAction,
    [string]$SuiteUpdatePackage,
    [string]$ExpectedSuiteManifestHash,
    [switch]$SdkCardOnly,
    [ValidateSet('Prepare','Check','Apply','Verify','Rollback')][string]$SdkCardAction,
    [string]$SdkCardStage,
    [string]$ExpectedSdkCardPlanHash,
    [switch]$DesktopDispatchOnly,
    [ValidateSet('Prepare','Check','Apply','Verify','Rollback')][string]$DesktopDispatchAction,
    [string]$DesktopDispatchStage,
    [string]$ExpectedDesktopDispatchPlanHash,
    [switch]$ExecutionRecoveryOnly,
    [ValidateSet('Prepare','Check','Apply','Verify','Rollback')][string]$ExecutionRecoveryAction,
    [string]$ExecutionRecoveryStage,
    [string]$ExpectedExecutionRecoveryPlanHash,
    [switch]$NoForceUpdate,
    [switch]$ControlPanelOnly,
    [string]$PreparedControlPanel,
    [string]$ExpectedControlPanelHash,
    [string]$ExpectedPreviousControlPanelHash,
    [string]$PreparedPanelCredentialStatus,
    [string]$ExpectedPanelCredentialStatusHash,
    [switch]$McpCredentialMaintenanceOnly,
    [string]$PreparedMcpCredentialMaintenance,
    [string]$ExpectedMcpCredentialMaintenancePlanHash,
    [switch]$RollbackMcpCredentialMaintenance,
    [switch]$ScheduledTaskControlOnly,
    [string]$PreparedScheduledTaskControl,
    [string]$ExpectedScheduledTaskControlPlanHash,
    [switch]$RollbackScheduledTaskControl,
    [switch]$ScheduledTaskReadPolicyOnly,
    [string]$PreparedReadPolicy,
    [switch]$NativeImageArtifactsOnly,
    [string]$PreparedNativeImages,
    [switch]$FeishuPresentationOnly,
    [string]$PreparedFeishuPresentation,
    [switch]$MemoryIntentRoutingOnly,
    [string]$PreparedMemoryIntentRouting
)

$ErrorActionPreference = 'Stop'
. (Join-Path (Split-Path -Parent $MyInvocation.MyCommand.Path) 'shared.ps1')

$suiteRoot = Get-SuiteRoot
if (@($PSBoundParameters.Keys | Where-Object { $_ -in @('SuiteUpdateOnly','SuiteUpdateAction','SuiteUpdatePackage','ExpectedSuiteManifestHash') }).Count) {
    $allowed = @('SuiteUpdateOnly','SuiteUpdateAction','SuiteUpdatePackage','ExpectedSuiteManifestHash')
    if (!$SuiteUpdateOnly -or !$SuiteUpdateAction -or @($PSBoundParameters.Keys | Where-Object { $_ -notin $allowed }).Count -or
        (($SuiteUpdateAction -eq 'Publish') -ne [bool]$SuiteUpdatePackage) -or
        ($SuiteUpdateAction -in @('Publish','Check','Apply','Idle','Verify','Rollback') -and $ExpectedSuiteManifestHash -cnotmatch '^[a-f0-9]{64}$')) {
        throw 'Use only SuiteUpdateOnly with a reviewed digest for this operation.'
    }
    if ($SuiteUpdateAction -eq 'Open') { & (Join-Path $suiteRoot 'scripts/suite-update-center.ps1'); return }
    & (Join-Path $suiteRoot 'scripts/suite-update.ps1') -Action $SuiteUpdateAction -PackageRoot $SuiteUpdatePackage -ExpectedManifestHash $ExpectedSuiteManifestHash
    return
}
if ($PSBoundParameters.ContainsKey('SdkCardOnly') -or $PSBoundParameters.ContainsKey('SdkCardAction') -or
    $PSBoundParameters.ContainsKey('SdkCardStage') -or $PSBoundParameters.ContainsKey('ExpectedSdkCardPlanHash')) {
    $allowed = @('SdkCardOnly','SdkCardAction','SdkCardStage','ExpectedSdkCardPlanHash')
    if (-not $SdkCardOnly -or -not $SdkCardAction -or -not $SdkCardStage -or
        @($PSBoundParameters.Keys | Where-Object { $_ -notin $allowed }).Count -gt 0) {
        throw 'SdkCardOnly requires an explicit action, a private suite tmp stage, and no other deployment mode.'
    }
    & (Join-Path $suiteRoot 'scripts/sync-live-sdk-card.ps1') -Action $SdkCardAction `
        -StageRoot $SdkCardStage -ExpectedPlanHash $ExpectedSdkCardPlanHash
    return
}
if ($PSBoundParameters.ContainsKey('DesktopDispatchOnly') -or $PSBoundParameters.ContainsKey('DesktopDispatchAction') -or
    $PSBoundParameters.ContainsKey('DesktopDispatchStage') -or $PSBoundParameters.ContainsKey('ExpectedDesktopDispatchPlanHash')) {
    $allowed = @('DesktopDispatchOnly','DesktopDispatchAction','DesktopDispatchStage','ExpectedDesktopDispatchPlanHash')
    if (-not $DesktopDispatchOnly -or -not $DesktopDispatchAction -or -not $DesktopDispatchStage -or
        @($PSBoundParameters.Keys | Where-Object { $_ -notin $allowed }).Count -gt 0) {
        throw 'DesktopDispatchOnly requires an explicit action, a private suite tmp stage, and no other deployment mode.'
    }
    & (Join-Path $suiteRoot 'scripts/sync-live-desktop-dispatch.ps1') -Action $DesktopDispatchAction `
        -StageRoot $DesktopDispatchStage -ExpectedPlanHash $ExpectedDesktopDispatchPlanHash
    return
}
if ($PSBoundParameters.ContainsKey('ExecutionRecoveryOnly') -or $PSBoundParameters.ContainsKey('ExecutionRecoveryAction') -or
    $PSBoundParameters.ContainsKey('ExecutionRecoveryStage') -or $PSBoundParameters.ContainsKey('ExpectedExecutionRecoveryPlanHash')) {
    $allowed = @('ExecutionRecoveryOnly','ExecutionRecoveryAction','ExecutionRecoveryStage','ExpectedExecutionRecoveryPlanHash')
    if (-not $ExecutionRecoveryOnly -or -not $ExecutionRecoveryAction -or -not $ExecutionRecoveryStage -or
        @($PSBoundParameters.Keys | Where-Object { $_ -notin $allowed }).Count -gt 0) {
        throw 'ExecutionRecoveryOnly requires an explicit action, a private suite tmp stage, and no other deployment mode.'
    }
    & (Join-Path $suiteRoot 'scripts/sync-live-execution-recovery.ps1') -Action $ExecutionRecoveryAction `
        -StageRoot $ExecutionRecoveryStage -ExpectedPlanHash $ExpectedExecutionRecoveryPlanHash
    return
}
if ($McpCredentialMaintenanceOnly) {
    if ($ControlPanelOnly -or $PreparedControlPanel -or $ExpectedControlPanelHash -or $ExpectedPreviousControlPanelHash -or $PreparedPanelCredentialStatus -or $ExpectedPanelCredentialStatusHash -or
        $ScheduledTaskControlOnly -or $PreparedScheduledTaskControl -or $ExpectedScheduledTaskControlPlanHash -or $RollbackScheduledTaskControl -or
        $ScheduledTaskReadPolicyOnly -or $PreparedReadPolicy -or $NativeImageArtifactsOnly -or $PreparedNativeImages -or
        $FeishuPresentationOnly -or $PreparedFeishuPresentation -or $MemoryIntentRoutingOnly -or $PreparedMemoryIntentRouting -or
        -not $PreparedMcpCredentialMaintenance -or $ExpectedMcpCredentialMaintenancePlanHash -notmatch '^[a-f0-9]{64}$') {
        throw 'Select only McpCredentialMaintenanceOnly and supply the reviewed credential maintenance plan and SHA-256'
    }
    $resolvedPlan = [System.IO.Path]::GetFullPath($PreparedMcpCredentialMaintenance)
    $stagingRoot = [System.IO.Path]::GetFullPath((Join-Path $suiteRoot 'tmp')).TrimEnd('\', '/')
    if ([System.IO.Path]::GetFileName($resolvedPlan) -cne 'plan.json' -or
        -not $resolvedPlan.StartsWith($stagingRoot + [System.IO.Path]::DirectorySeparatorChar, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw 'Credential maintenance requires the fixed plan.json inside suite tmp'
    }
    $action = if ($RollbackMcpCredentialMaintenance) { 'Rollback' } else { 'Apply' }
    $patchScript = Join-Path $suiteRoot 'scripts\sync-live-mcp-credential-maintenance.ps1'
    & $patchScript -Action $action -StageRoot ([System.IO.Path]::GetDirectoryName($resolvedPlan)) -ExpectedPlanHash $ExpectedMcpCredentialMaintenancePlanHash
    return
}
if ($PreparedMcpCredentialMaintenance -or $ExpectedMcpCredentialMaintenancePlanHash -or $RollbackMcpCredentialMaintenance) {
    throw 'Credential maintenance plan requires McpCredentialMaintenanceOnly'
}
if ($PreparedControlPanel -or $ExpectedControlPanelHash -or $ExpectedPreviousControlPanelHash) {
    if (-not $ControlPanelOnly -or -not $PreparedControlPanel -or $ExpectedControlPanelHash -notmatch '^[a-f0-9]{64}$' -or $ExpectedPreviousControlPanelHash -notmatch '^[a-f0-9]{64}$') {
        throw 'Prepared panel deployment requires ControlPanelOnly, a candidate path, and both reviewed SHA-256 hashes'
    }
}
if ($PreparedPanelCredentialStatus -or $ExpectedPanelCredentialStatusHash) {
    if (-not $ControlPanelOnly -or -not $PreparedControlPanel -or -not $PreparedPanelCredentialStatus -or $ExpectedPanelCredentialStatusHash -notmatch '^[a-f0-9]{64}$') {
        throw 'Panel credential status companion requires a prepared ControlPanelOnly deployment and a reviewed companion SHA-256 hash'
    }
}
if ($ScheduledTaskControlOnly) {
    if ($ControlPanelOnly -or $ScheduledTaskReadPolicyOnly -or $PreparedReadPolicy -or $NativeImageArtifactsOnly -or $PreparedNativeImages -or $FeishuPresentationOnly -or $PreparedFeishuPresentation -or $MemoryIntentRoutingOnly -or $PreparedMemoryIntentRouting -or -not $PreparedScheduledTaskControl -or $ExpectedScheduledTaskControlPlanHash -notmatch '^[a-f0-9]{64}$') {
        throw 'Select only ScheduledTaskControlOnly and supply a reviewed PreparedScheduledTaskControl plan'
    }
    $action = if ($RollbackScheduledTaskControl) { 'rollback' } else { 'apply' }
    $patchScript = Join-Path $suiteRoot 'scripts\prepare-live-scheduled-task-control.mjs'
    & node $patchScript $action $PreparedScheduledTaskControl $ExpectedScheduledTaskControlPlanHash
    if ($LASTEXITCODE -ne 0) { throw "Scheduled task control $action failed" }
    return
}
if ($PreparedScheduledTaskControl -or $ExpectedScheduledTaskControlPlanHash -or $RollbackScheduledTaskControl) { throw 'Scheduled task control plan requires ScheduledTaskControlOnly' }
if ($MemoryIntentRoutingOnly) {
    if ($ControlPanelOnly -or $ScheduledTaskReadPolicyOnly -or $PreparedReadPolicy -or $NativeImageArtifactsOnly -or $PreparedNativeImages -or $FeishuPresentationOnly -or $PreparedFeishuPresentation) { throw 'Select only one narrow deployment mode' }
    $patchScript = Join-Path $suiteRoot 'scripts\sync-live-memory-intent-routing.mjs'
    if ($PreparedMemoryIntentRouting) { & node $patchScript apply $PreparedMemoryIntentRouting }
    else { & node $patchScript prepare }
    if ($LASTEXITCODE -ne 0) { throw 'Memory intent routing deployment failed' }
    return
}
if ($PreparedMemoryIntentRouting) { throw 'PreparedMemoryIntentRouting requires MemoryIntentRoutingOnly' }
if ($FeishuPresentationOnly) {
    if ($ControlPanelOnly -or $ScheduledTaskReadPolicyOnly -or $PreparedReadPolicy -or $NativeImageArtifactsOnly -or $PreparedNativeImages) { throw 'Select only one narrow deployment mode' }
    $patchScript = Join-Path $suiteRoot 'scripts\sync-live-feishu-presentation.mjs'
    if ($PreparedFeishuPresentation) { & node $patchScript apply $PreparedFeishuPresentation }
    else { & node $patchScript prepare }
    if ($LASTEXITCODE -ne 0) { throw 'Feishu presentation deployment failed' }
    return
}
if ($PreparedFeishuPresentation) { throw 'PreparedFeishuPresentation requires FeishuPresentationOnly' }
if ($NativeImageArtifactsOnly) {
    if ($ControlPanelOnly -or $ScheduledTaskReadPolicyOnly -or $PreparedReadPolicy) { throw 'Select only one narrow deployment mode' }
    if (-not $PreparedNativeImages) { throw 'NativeImageArtifactsOnly requires a reviewed PreparedNativeImages plan; preparation is not supported' }
    $patchScript = Join-Path $suiteRoot 'scripts\sync-live-native-images.mjs'
    & node $patchScript apply $PreparedNativeImages
    if ($LASTEXITCODE -ne 0) { throw 'Native image artifacts deployment failed' }
    return
}
if ($PreparedNativeImages) { throw 'PreparedNativeImages requires NativeImageArtifactsOnly' }

$userHome = [Environment]::GetFolderPath([Environment+SpecialFolder]::UserProfile)

$liveCore = Join-Path $userHome '.codex\skills\claude-to-im-core'
$liveRuntime = Join-Path $userHome '.codex\skills\claude-to-im'

$suiteCore = Join-Path $suiteRoot 'packages\bridge-core'
$suiteRuntime = Join-Path $suiteRoot 'packages\bridge-runtime'
$suiteMcpManifests = Join-Path $suiteRoot 'config\mcp.d'
$suiteSkillManifests = Join-Path $suiteRoot 'config\skills.d'
$suitePluginManifests = Join-Path $suiteRoot 'config\plugins.d'
$suiteRuntimeManifests = Join-Path $suiteRoot 'config\runtime.d'
$suiteActionManifests = Join-Path $suiteRoot 'config\action-manifests.d'
$suiteFeishuEmojiCatalog = Join-Path $suiteRoot 'config\feishu-emoji.d'
$suiteExtensionCatalog = Join-Path $suiteRoot 'config\extension-catalog.json'
$suiteControlPanel = Join-Path $suiteRoot 'apps\control-panel'
$portableDir = Join-Path $suiteRoot 'release\portable'
$livePanelDir = Join-Path $liveRuntime 'dist\control-panel'
$builtPanelDir = if ($env:CTI_RELEASE_CONTROL_PANEL_DIR) {
    $env:CTI_RELEASE_CONTROL_PANEL_DIR
} else {
    Join-Path $suiteRoot 'release\artifacts\control-panel'
}

if ($ScheduledTaskReadPolicyOnly) {
    if ($ControlPanelOnly) { throw 'Select only one narrow deployment mode' }
    $patchScript = Join-Path $suiteRoot 'scripts\sync-live-scheduled-task-read-policy.mjs'
    if ($PreparedReadPolicy) { & node $patchScript apply $PreparedReadPolicy }
    else { & node $patchScript prepare }
    if ($LASTEXITCODE -ne 0) { throw 'Scheduled-task read policy deployment failed' }
    return
}
if ($PreparedReadPolicy) { throw 'PreparedReadPolicy requires ScheduledTaskReadPolicyOnly' }

function Copy-PathContent {
    param(
        [string]$Source,
        [string]$Target,
        [string[]]$ExcludeDirectories = @('node_modules', 'bin', 'obj', '.git', 'coverage', '.turbo', '.next', 'release', 'CodexImSuiteControlPanel.exe.WebView2'),
        [string[]]$ExcludeFiles = @('*.tmp')
    )

    if (-not (Test-Path -LiteralPath $Source)) {
        throw "Source not found: $Source"
    }

    New-Item -ItemType Directory -Force -Path $Target | Out-Null
    $args = @($Source, $Target, '/MIR')
    if ($ExcludeDirectories.Count -gt 0) {
        $args += '/XD'
        $args += $ExcludeDirectories
    }
    if ($ExcludeFiles.Count -gt 0) {
        $args += '/XF'
        $args += $ExcludeFiles
    }

    robocopy @args | Out-Null
    $code = $LASTEXITCODE
    if ($code -ge 8) {
        throw "robocopy failed ($code): $Source -> $Target"
    }
}

function Copy-ExistingFile {
    param(
        [string]$Source,
        [string]$Target
    )

    if (-not (Test-Path -LiteralPath $Source)) {
        return
    }

    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $Target) | Out-Null
    $maxAttempts = 10
    for ($attempt = 1; $attempt -le $maxAttempts; $attempt += 1) {
        try {
            Copy-Item -LiteralPath $Source -Destination $Target -Force -ErrorAction Stop
            return
        } catch {
            if ($attempt -ge $maxAttempts -or -not ($_.Exception -is [System.IO.IOException])) {
                throw
            }
            Start-Sleep -Milliseconds (200 * $attempt)
        }
    }
}

function Copy-ExistingDirectory {
    param(
        [string]$Source,
        [string]$Target
    )

    if (Test-Path -LiteralPath $Source) {
        Copy-PathContent -Source $Source -Target $Target
    }
}

function Get-PackageDependencyVersion {
    param(
        [string]$PackageJsonPath,
        [string]$PackageName
    )

    if (-not (Test-Path -LiteralPath $PackageJsonPath)) {
        return $null
    }

    $package = Get-Content -Raw -LiteralPath $PackageJsonPath | ConvertFrom-Json
    foreach ($section in @('dependencies', 'optionalDependencies', 'devDependencies')) {
        $items = $package.$section
        if ($null -ne $items -and $items.PSObject.Properties.Name -contains $PackageName) {
            return [string]$items.PSObject.Properties[$PackageName].Value
        }
    }

    return $null
}

function Convert-NpmRangeToInstallVersion {
    param([string]$Range)

    if ([string]::IsNullOrWhiteSpace($Range)) {
        return $null
    }

    $trimmed = $Range.Trim()
    if ($trimmed -match '^[\^~>=<\s]*(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)$') {
        return $Matches[1]
    }

    return $trimmed
}

function Get-InstalledNodePackageVersion {
    param(
        [string]$Root,
        [string]$PackageName
    )

    $packageJson = Join-Path $Root ("node_modules\" + $PackageName.Replace('/', '\') + "\package.json")
    if (-not (Test-Path -LiteralPath $packageJson)) {
        return $null
    }

    $package = Get-Content -Raw -LiteralPath $packageJson | ConvertFrom-Json
    return [string]$package.version
}

function Ensure-NpmPackageVersion {
    param(
        [string]$Root,
        [string]$PackageName,
        [string]$RequiredRange
    )

    $requiredVersion = Convert-NpmRangeToInstallVersion -Range $RequiredRange
    if ([string]::IsNullOrWhiteSpace($requiredVersion)) {
        return
    }

    $installedVersion = Get-InstalledNodePackageVersion -Root $Root -PackageName $PackageName
    if ($installedVersion -eq $requiredVersion) {
        return
    }

    $currentLabel = if ([string]::IsNullOrWhiteSpace($installedVersion)) { 'missing' } else { $installedVersion }
    Write-Host "install live dependency $PackageName@$requiredVersion (current: $currentLabel)"
    Push-Location $Root
    try {
        npm install "$PackageName@$requiredVersion" --no-save --package-lock=false | Out-Host
    } finally {
        Pop-Location
    }
}

function Invoke-SuiteNpmBuild {
    param(
        [string]$WorkspaceName,
        [string]$Description
    )

    Write-Host "build suite $Description"
    Push-Location $suiteRoot
    try {
        npm --workspace $WorkspaceName run build | Out-Host
    } finally {
        Pop-Location
    }
}

function Invoke-ControlPanelWebBuild {
    param([string]$Path)

    if (-not (Test-Path -LiteralPath (Join-Path $Path 'package.json'))) {
        throw "control-panel web package.json not found: $Path"
    }

    Write-Host "build suite control-panel web"
    Push-Location $Path
    try {
        if (-not (Test-Path -LiteralPath 'node_modules')) {
            if (Test-Path -LiteralPath 'package-lock.json') {
                npm ci | Out-Host
            } else {
                npm install | Out-Host
            }
            if ($LASTEXITCODE -ne 0) {
                throw "control-panel web dependency install failed"
            }
        }
        npm run build | Out-Host
        if ($LASTEXITCODE -ne 0) {
            throw "control-panel web build failed"
        }
    } finally {
        Pop-Location
    }
}

function Invoke-ControlPanelPublish {
    param([string]$OutputDir)

    $project = Join-Path $suiteControlPanel 'CodexImSuite.ControlPanel.csproj'
    if (-not (Test-Path -LiteralPath $project)) {
        throw "control-panel project not found: $project"
    }

    Write-Host "publish suite control-panel"
    Clear-RunningProcessInPathForUpdate -Roots @($OutputDir) -Purpose 'control panel publish' -NoForceUpdate:$NoForceUpdate
    if (Test-Path -LiteralPath $OutputDir) {
        Remove-PathForUpdate -Path $OutputDir -Purpose 'control panel publish cleanup'
    }
    dotnet publish $project -c Release -r win-x64 --self-contained false -p:PublishSingleFile=true -p:IncludeNativeLibrariesForSelfExtract=true -o $OutputDir | Out-Host
    if ($LASTEXITCODE -ne 0) {
        throw "control-panel publish failed"
    }
}

function Get-ControlPanelDeploymentHash {
    param([string]$Root)

    $resolvedRoot = [System.IO.Path]::GetFullPath($Root).TrimEnd('\', '/')
    $entries = @(Get-ChildItem -LiteralPath $resolvedRoot -Recurse -File -Force |
        Where-Object {
            $relative = $_.FullName.Substring($resolvedRoot.Length).TrimStart('\', '/')
            $parts = $relative -split '[\\/]'
            return $_.Name -ne 'control-panel-deployment-receipt.json' -and
                $parts -notcontains 'CodexImSuiteControlPanel.exe.WebView2'
        } |
        ForEach-Object {
            $relative = $_.FullName.Substring($resolvedRoot.Length).TrimStart('\', '/').Replace('\', '/')
            "$relative`n$((Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash)"
        } | Sort-Object)
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        return [System.BitConverter]::ToString($sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes(($entries -join "`n")))).Replace('-', '').ToLowerInvariant()
    } finally {
        $sha.Dispose()
    }
}

function Write-ControlPanelDeploymentReceipt {
    param(
        [string]$PanelRoot,
        [string]$SourceHash,
        [string]$PreviousHash,
        [string]$BackupRoot,
        [string]$ReleaseRunId,
        [psobject]$CredentialStatusCompanion
    )

    $receipt = [pscustomobject]@{
        schema = 'codex-im-suite/control-panel-deployment/v1'
        mode = 'control-panel-only'
        generatedAt = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
        releaseRunId = if ($ReleaseRunId) { $ReleaseRunId } else { $null }
        sourceHash = $SourceHash
        deployedHash = Get-ControlPanelDeploymentHash -Root $PanelRoot
        previousHash = if ($PreviousHash) { $PreviousHash } else { $null }
        backupPath = if ($BackupRoot) { $BackupRoot } else { $null }
        executable = Get-ReleasePanelSummary -Path (Join-Path $PanelRoot 'CodexImSuiteControlPanel.exe')
    }
    if ($receipt.sourceHash -ne $receipt.deployedHash) {
        throw 'control-panel-only deployed content hash does not match published content'
    }
    if ($CredentialStatusCompanion) {
        $receipt | Add-Member -NotePropertyName credentialStatusCompanion -NotePropertyValue ([pscustomobject]@{
            path = $CredentialStatusCompanion.target
            sha256 = $CredentialStatusCompanion.hash
            created = $CredentialStatusCompanion.created
        })
    }
    $path = Join-Path $PanelRoot 'control-panel-deployment-receipt.json'
    $receipt | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $path -Encoding UTF8
    return $path
}

function Assert-ControlPanelCompanionPath {
    param([string]$Path)
    $current = [System.IO.Path]::GetFullPath($Path)
    while ($current) {
        $item = Get-Item -LiteralPath $current -Force -ErrorAction Stop
        if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw 'Reparse point in credential status companion path' }
        $current = [System.IO.Path]::GetDirectoryName($current)
    }
}

function Test-ControlPanelCompanionAlreadyInstalled {
    param([psobject]$Companion)
    Assert-ControlPanelCompanionPath -Path ([System.IO.Path]::GetDirectoryName($Companion.target))
    if (-not (Test-Path -LiteralPath $Companion.target)) { return $false }
    Assert-ControlPanelCompanionPath -Path $Companion.target
    if (-not (Test-Path -LiteralPath $Companion.target -PathType Leaf) -or
        (Get-FileHash -LiteralPath $Companion.target -Algorithm SHA256).Hash -ne $Companion.hash) {
        throw 'Existing credential status companion differs from the reviewed candidate; refusing replacement'
    }
    return $true
}

function Install-ControlPanelCredentialStatusCompanion {
    param([psobject]$Companion)
    Assert-ControlPanelCompanionPath -Path $Companion.source
    if ((Get-FileHash -LiteralPath $Companion.source -Algorithm SHA256).Hash -ne $Companion.hash) { throw 'Prepared credential status companion changed after review' }
    if (Test-ControlPanelCompanionAlreadyInstalled -Companion $Companion) { return }

    $stage = Join-Path ([System.IO.Path]::GetDirectoryName($Companion.target)) ('.mcp-credential-status-' + [guid]::NewGuid().ToString('N') + '.tmp')
    $ownsStage = $false
    try {
        $destination = [System.IO.File]::Open($stage, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
        $ownsStage = $true
        try {
            $inputStream = [System.IO.File]::OpenRead($Companion.source)
            try { $inputStream.CopyTo($destination) } finally { $inputStream.Dispose() }
            $destination.Flush($true)
        } finally { $destination.Dispose() }
        if ((Get-FileHash -LiteralPath $stage -Algorithm SHA256).Hash -ne $Companion.hash) { throw 'Staged credential status companion does not match the reviewed hash' }

        # Same-directory rename creates the fixed target atomically and never overwrites an existing file.
        [System.IO.File]::Move($stage, $Companion.target)
        $ownsStage = $false
        $Companion.created = $true
        if (-not (Test-ControlPanelCompanionAlreadyInstalled -Companion $Companion)) { throw 'Installed credential status companion could not be verified' }
    } finally {
        if ($ownsStage) { Remove-Item -LiteralPath $stage -Force }
    }
}

function Invoke-ControlPanelOnlySync {
    # Restrict publish cleanup to a child of the suite's artifact directory. A
    # custom output must never point at a live runtime, source tree or drive root.
    $artifactRoot = [System.IO.Path]::GetFullPath((Join-Path $suiteRoot 'release\artifacts')).TrimEnd('\', '/')
    if ($PreparedControlPanel) {
        $stagingRoot = [System.IO.Path]::GetFullPath((Join-Path $suiteRoot 'tmp')).TrimEnd('\', '/')
        $script:builtPanelDir = [System.IO.Path]::GetFullPath($PreparedControlPanel).TrimEnd('\', '/')
        if (-not $builtPanelDir.StartsWith($stagingRoot + [System.IO.Path]::DirectorySeparatorChar, [System.StringComparison]::OrdinalIgnoreCase)) {
            throw 'Prepared control panel must be within suite tmp'
        }
        foreach ($root in @($builtPanelDir, $livePanelDir)) {
            for ($item = Get-Item -LiteralPath $root -Force; $null -ne $item; $item = $item.Parent) {
                if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw 'Reparse point in prepared panel deployment path' }
                if ($item.FullName -eq $suiteRoot -or $item.FullName -eq $userHome) { break }
            }
            $redirected = Get-ChildItem -LiteralPath $root -Recurse -Force | Where-Object { $_.Attributes -band [System.IO.FileAttributes]::ReparsePoint } | Select-Object -First 1
            if ($redirected) { throw 'Reparse point inside prepared panel deployment tree' }
        }
    } else {
        $script:builtPanelDir = [System.IO.Path]::GetFullPath($builtPanelDir).TrimEnd('\', '/')
        if (-not $builtPanelDir.StartsWith($artifactRoot + [System.IO.Path]::DirectorySeparatorChar, [System.StringComparison]::OrdinalIgnoreCase)) {
            throw "control-panel-only publish output must be a child of $artifactRoot"
        }
        Write-Host 'control-panel-only: build suite control-panel web and publish'
        Invoke-ControlPanelWebBuild -Path (Join-Path $suiteControlPanel 'web')
        Invoke-ControlPanelPublish -OutputDir $builtPanelDir
    }

    $builtPanelExe = Join-Path $builtPanelDir 'CodexImSuiteControlPanel.exe'
    if (-not (Test-Path -LiteralPath $builtPanelExe -PathType Leaf)) {
        throw "control-panel publish did not produce executable: $builtPanelExe"
    }

    $sourceHash = Get-ControlPanelDeploymentHash -Root $builtPanelDir
    $previousHash = if (Test-Path -LiteralPath $livePanelDir) {
        Get-ControlPanelDeploymentHash -Root $livePanelDir
    } else {
        '<missing>'
    }
    if ($PreparedControlPanel -and ($sourceHash -ne $ExpectedControlPanelHash -or $previousHash -ne $ExpectedPreviousControlPanelHash)) {
        throw 'Prepared panel candidate or live panel changed after review'
    }
    $companion = $null
    if ($PreparedPanelCredentialStatus) {
        $stagingRoot = [System.IO.Path]::GetFullPath((Join-Path $suiteRoot 'tmp')).TrimEnd('\', '/')
        $companionSource = [System.IO.Path]::GetFullPath($PreparedPanelCredentialStatus)
        $companionName = 'mcp-credential-status-cli.mjs'
        if (-not $companionSource.StartsWith($stagingRoot + [System.IO.Path]::DirectorySeparatorChar, [System.StringComparison]::OrdinalIgnoreCase) -or
            [System.IO.Path]::GetFileName($companionSource) -ne $companionName) {
            throw 'Prepared credential status companion must be the fixed filename within suite tmp'
        }
        Assert-ControlPanelCompanionPath -Path $companionSource
        if (-not (Test-Path -LiteralPath $companionSource -PathType Leaf)) { throw 'Prepared credential status companion is not a file' }
        $companionLength = (Get-Item -LiteralPath $companionSource -Force).Length
        if ($companionLength -lt 1 -or $companionLength -gt 1MB -or
            (Get-FileHash -LiteralPath $companionSource -Algorithm SHA256).Hash -ne $ExpectedPanelCredentialStatusHash) {
            throw 'Prepared credential status companion does not match the reviewed hash or file bounds'
        }
        $companion = [pscustomobject]@{
            source = $companionSource
            target = Join-Path $liveRuntime ('dist\' + $companionName)
            hash = $ExpectedPanelCredentialStatusHash.ToLowerInvariant()
            created = $false
        }
        $null = Test-ControlPanelCompanionAlreadyInstalled -Companion $companion
    }

    # Only after a successful build may the live panel process be stopped. The
    # runtime and core roots are deliberately absent from this process-lock check.
    Clear-RunningProcessInPathForUpdate -Roots @($livePanelDir, $builtPanelDir) -Purpose 'control panel only deployment' -NoForceUpdate:$NoForceUpdate

    if ($PreparedControlPanel -and ((Get-ControlPanelDeploymentHash -Root $builtPanelDir) -ne $sourceHash -or (Get-ControlPanelDeploymentHash -Root $livePanelDir) -ne $previousHash)) {
        throw 'Prepared panel candidate or live panel changed while closing the panel'
    }

    $backupRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("codex-im-suite-panel-backup-" + [guid]::NewGuid().ToString('N'))
    $hasPreviousPanel = Test-Path -LiteralPath $livePanelDir
    if ($hasPreviousPanel) {
        Copy-PathContent -Source $livePanelDir -Target $backupRoot
    }
    $panelWriteStarted = $false
    try {
        if ($companion) { Install-ControlPanelCredentialStatusCompanion -Companion $companion }
        $panelWriteStarted = $true
        Copy-ExistingDirectory -Source $builtPanelDir -Target $livePanelDir

        foreach ($legacyPath in @(
                (Join-Path $livePanelDir 'ClaudeToImControlPanel.exe'),
                (Join-Path $livePanelDir 'ClaudeToImControlPanel.pdb'))) {
            if (Test-Path -LiteralPath $legacyPath) {
                Remove-Item -LiteralPath $legacyPath -Force
            }
        }

        if ($companion -and -not (Test-ControlPanelCompanionAlreadyInstalled -Companion $companion)) { throw 'Credential status companion disappeared before panel receipt' }
        $receiptPath = Write-ControlPanelDeploymentReceipt `
            -PanelRoot $livePanelDir `
            -SourceHash $sourceHash `
            -PreviousHash $previousHash `
            -BackupRoot $(if ($hasPreviousPanel) { $backupRoot } else { $null }) `
            -ReleaseRunId $env:CTI_RELEASE_RUN_ID `
            -CredentialStatusCompanion $companion
        Write-Host "control-panel-only deployment complete: $livePanelDir"
        Write-Host "control-panel-only receipt: $receiptPath"
        if ($hasPreviousPanel) { Write-Host "control-panel-only previous panel backup: $backupRoot" }
    }
    catch {
        Write-Warning "control-panel-only deployment failed; restoring previous panel: $($_.Exception.Message)"
        try {
            if ($panelWriteStarted) {
                if ($hasPreviousPanel) {
                    Copy-PathContent -Source $backupRoot -Target $livePanelDir
                } elseif (Test-Path -LiteralPath $livePanelDir) {
                    Remove-PathForUpdate -Path $livePanelDir -Purpose 'control panel only rollback'
                }
            }
        } finally {
            if ($companion -and $companion.created -and (Test-ControlPanelCompanionAlreadyInstalled -Companion $companion)) {
                Remove-Item -LiteralPath $companion.target -Force
            }
        }
        throw
    }
}

if ($ControlPanelOnly) {
    Invoke-ControlPanelOnlySync
    return
}

Invoke-SuiteNpmBuild -WorkspaceName 'packages/bridge-core' -Description 'bridge-core'
Invoke-SuiteNpmBuild -WorkspaceName 'packages/bridge-runtime' -Description 'bridge-runtime'
Assert-SuiteRuntimeDistribution -RuntimeRoot $suiteRuntime -Target 'build output for live skill'

Invoke-ControlPanelWebBuild -Path (Join-Path $suiteControlPanel 'web')
Invoke-ControlPanelPublish -OutputDir $builtPanelDir

Clear-RunningProcessInPathForUpdate -Roots @($liveRuntime, $liveCore, $portableDir) -Purpose 'sync live skill' -NoForceUpdate:$NoForceUpdate
Write-Host "sync suite bridge-core -> live skill"
Copy-ExistingDirectory -Source (Join-Path $suiteCore 'src') -Target (Join-Path $liveCore 'src')
Copy-ExistingDirectory -Source (Join-Path $suiteCore 'dist') -Target (Join-Path $liveCore 'dist')

$coreFiles = @(
    'package.json',
    'package-lock.json',
    'tsconfig.json',
    'tsconfig.build.json',
    'README.md',
    'README.zh-CN.md',
    'LICENSE'
)

foreach ($name in $coreFiles) {
    Copy-ExistingFile -Source (Join-Path $suiteCore $name) -Target (Join-Path $liveCore $name)
}

Write-Host "sync suite bridge-runtime -> live skill"
Copy-ExistingDirectory -Source (Join-Path $suiteRuntime 'src') -Target (Join-Path $liveRuntime 'src')
Copy-ExistingDirectory -Source (Join-Path $suiteRuntime 'scripts') -Target (Join-Path $liveRuntime 'scripts')
Copy-ExistingDirectory -Source $suiteMcpManifests -Target (Join-Path $liveRuntime 'mcp.d')
Copy-ExistingDirectory -Source $suiteSkillManifests -Target (Join-Path $liveRuntime 'skills.d')
Copy-ExistingDirectory -Source $suitePluginManifests -Target (Join-Path $liveRuntime 'plugins.d')
Copy-ExistingDirectory -Source $suiteRuntimeManifests -Target (Join-Path $liveRuntime 'config\runtime.d')
Copy-ExistingDirectory -Source $suiteActionManifests -Target (Join-Path $liveRuntime 'config\action-manifests.d')
Copy-ExistingDirectory -Source $suiteFeishuEmojiCatalog -Target (Join-Path $liveRuntime 'config\feishu-emoji.d')
Copy-ExistingFile -Source $suiteExtensionCatalog -Target (Join-Path $liveRuntime 'config\extension-catalog.json')
Copy-ExistingDirectory -Source (Join-Path $suiteRuntime 'docs') -Target (Join-Path $liveRuntime 'docs')
Copy-ExistingDirectory -Source (Join-Path $suiteRuntime 'references') -Target (Join-Path $liveRuntime 'references')
Copy-ExistingDirectory -Source (Join-Path $suiteRuntime 'evals') -Target (Join-Path $liveRuntime 'evals')
Copy-ExistingDirectory -Source (Join-Path $suiteRuntime 'dist') -Target (Join-Path $liveRuntime 'dist')
Assert-SuiteRuntimeDistribution -RuntimeRoot $liveRuntime -Target 'synced live skill'

$runtimeFiles = @(
    'package.json',
    'package-lock.json',
    'tsconfig.json',
    'README.md',
    'README_CN.md',
    'SKILL.md',
    'AGENTS.md',
    'CLAUDE.md',
    'AI-MAINTENANCE.md',
    'SECURITY.md',
    'config.env.example',
    'LICENSE'
)

foreach ($name in $runtimeFiles) {
    Copy-ExistingFile -Source (Join-Path $suiteRuntime $name) -Target (Join-Path $liveRuntime $name)
}

$codexSdkRange = Get-PackageDependencyVersion -PackageJsonPath (Join-Path $suiteRuntime 'package.json') -PackageName '@openai/codex-sdk'
Ensure-NpmPackageVersion -Root $liveRuntime -PackageName '@openai/codex-sdk' -RequiredRange $codexSdkRange

Copy-ExistingFile -Source (Join-Path $suiteRoot 'scripts\export-glb-asset-package.ps1') -Target (Join-Path $liveRuntime 'scripts\export-glb-asset-package.ps1')
Copy-ExistingFile -Source (Join-Path $suiteRoot 'scripts\export-glb-asset-package.py') -Target (Join-Path $liveRuntime 'scripts\export-glb-asset-package.py')

Write-Host "remove live legacy tools mirror"
$liveToolsDir = Join-Path $liveRuntime 'tools'
if (Test-Path -LiteralPath $liveToolsDir) {
    Remove-Item -LiteralPath $liveToolsDir -Recurse -Force
}

Write-Host "remove live legacy local-agent tool manifests"
$liveLegacyLocalAgentToolManifestDir = Join-Path $liveRuntime 'config\local-agent-tools.d'
if (Test-Path -LiteralPath $liveLegacyLocalAgentToolManifestDir) {
    Remove-Item -LiteralPath $liveLegacyLocalAgentToolManifestDir -Recurse -Force
}

$builtPanelExe = Join-Path $builtPanelDir 'CodexImSuiteControlPanel.exe'
$builtPanelPdb = Join-Path $builtPanelDir 'CodexImSuiteControlPanel.pdb'
$livePanelDir = Join-Path $liveRuntime 'dist\control-panel'
Copy-ExistingDirectory -Source $builtPanelDir -Target $livePanelDir
Copy-ExistingFile -Source $builtPanelExe -Target (Join-Path $livePanelDir 'CodexImSuiteControlPanel.exe')
Copy-ExistingFile -Source $builtPanelPdb -Target (Join-Path $livePanelDir 'CodexImSuiteControlPanel.pdb')

$legacyPanelExe = Join-Path $livePanelDir 'ClaudeToImControlPanel.exe'
$legacyPanelPdb = Join-Path $livePanelDir 'ClaudeToImControlPanel.pdb'
foreach ($legacyPath in @($legacyPanelExe, $legacyPanelPdb)) {
    if (Test-Path -LiteralPath $legacyPath) {
        Remove-Item -LiteralPath $legacyPath -Force
    }
}

$runtimeContent = Get-SuiteReleaseActualContentMap -SuiteRoot $suiteRoot -TargetRoot $liveRuntime -Layout 'LiveRuntime'
$runtimeFingerprint = New-SuiteReleaseFingerprint `
    -SuiteRoot $suiteRoot `
    -TargetName 'live runtime skill' `
    -TargetRole 'runtime copy generated from suite' `
    -ReleaseRunId $env:CTI_RELEASE_RUN_ID `
    -Content $runtimeContent `
    -ManifestSummary (Get-ReleaseManifestSummary -Root $liveRuntime) `
    -PanelSummary (Get-ReleasePanelSummary -Path (Join-Path $livePanelDir 'CodexImSuiteControlPanel.exe'))
Write-SuiteReleaseFingerprint -TargetRoot $liveRuntime -Fingerprint $runtimeFingerprint | Out-Null

$coreContent = Get-SuiteReleaseActualContentMap -SuiteRoot $suiteRoot -TargetRoot $liveCore -Layout 'LiveCore'
$coreFingerprint = New-SuiteReleaseFingerprint `
    -SuiteRoot $suiteRoot `
    -TargetName 'live core skill' `
    -TargetRole 'runtime copy generated from suite' `
    -ReleaseRunId $env:CTI_RELEASE_RUN_ID `
    -Content $coreContent `
    -ManifestSummary (Get-ReleaseManifestSummary -Root $liveCore) `
    -PanelSummary (Get-ReleasePanelSummary -Path (Join-Path $liveCore 'dist\control-panel\CodexImSuiteControlPanel.exe'))
Write-SuiteReleaseFingerprint -TargetRoot $liveCore -Fingerprint $coreFingerprint | Out-Null

Write-Host "sync complete: suite -> live skills"
