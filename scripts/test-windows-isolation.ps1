param(
    [ValidateSet('All', 'ReadWrite', 'ReadOnly', 'HostCrash', 'ManagedRunner', 'NativeHost', 'NodeClient', 'ProjectionOwner', 'WritebackSource', 'WritebackTransaction', 'NodeProjection', 'TurnSession', 'McpExchange', 'McpProduction', 'ToolDirectories', 'ToolRuntimes', 'GitPython', 'AssetExport', 'BlenderExport')]
    [string]$Mode = 'All',
    [string]$GitRuntimeRoot,
    [string]$PythonRuntimeRoot,
    [string]$BlenderRuntimeRoot,
    [string]$WritebackOtherVolumeRoot
)

$ErrorActionPreference = 'Stop'
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) {
    throw 'This acceptance probe requires Windows.'
}
if ($WritebackOtherVolumeRoot) {
    if ($Mode -ne 'TurnSession' -or $WritebackOtherVolumeRoot -notmatch '^[A-Za-z]:\\$') {
        throw 'Cross-volume acceptance requires -Mode TurnSession and an explicit local drive root.'
    }
    $WritebackOtherVolumeRoot = (Resolve-Path -LiteralPath $WritebackOtherVolumeRoot).Path
    if ($WritebackOtherVolumeRoot -eq [IO.Path]::GetPathRoot([IO.Path]::GetTempPath())) {
        throw 'The proof project drive must differ from the temporary scratch drive.'
    }
}
if ($Mode -eq 'BlenderExport' -or ($Mode -eq 'All' -and $BlenderRuntimeRoot)) {
    if (!$BlenderRuntimeRoot -or !(Test-Path -LiteralPath (Join-Path $BlenderRuntimeRoot 'blender.exe') -PathType Leaf)) {
        throw 'BlenderExport requires a complete official portable Blender distribution; provide -BlenderRuntimeRoot.'
    }
    $BlenderRuntimeRoot = (Resolve-Path -LiteralPath $BlenderRuntimeRoot).Path
}

$verifyGit = $Mode -eq 'GitPython' -or ($Mode -in @('All', 'ToolRuntimes') -and [bool]$GitRuntimeRoot)
if ($Mode -in @('All', 'ToolRuntimes', 'GitPython')) {
    $dependencies = Join-Path ([Environment]::GetFolderPath('UserProfile')) '.cache\codex-runtimes\codex-primary-runtime\dependencies'
    if (-not $PythonRuntimeRoot) { $PythonRuntimeRoot = Join-Path $dependencies 'python' }
    if (-not (Test-Path -LiteralPath (Join-Path $PythonRuntimeRoot 'python.exe') -PathType Leaf)) {
        throw 'ToolRuntimes requires a complete portable Python installation; provide -PythonRuntimeRoot.'
    }
    if ($verifyGit) {
        if (-not $GitRuntimeRoot) { $GitRuntimeRoot = Join-Path $dependencies 'native\git' }
        if (-not (Test-Path -LiteralPath (Join-Path $GitRuntimeRoot 'cmd\git.exe') -PathType Leaf)) {
            throw 'GitPython requires a complete portable Git installation; provide -GitRuntimeRoot.'
        }
        $GitRuntimeRoot = (Resolve-Path -LiteralPath $GitRuntimeRoot).Path
    }
    $PythonRuntimeRoot = (Resolve-Path -LiteralPath $PythonRuntimeRoot).Path
}

$suiteRoot = Split-Path -Parent $PSScriptRoot
$fixtureProject = Join-Path $PSScriptRoot '__tests__\fixtures\windows-appcontainer\AppContainerProof.csproj'
$fixtureDll = Join-Path $PSScriptRoot '__tests__\fixtures\windows-appcontainer\bin\Release\net9.0-windows\AppContainerProof.dll'
$nativeHostDll = Join-Path $suiteRoot 'packages\bridge-runtime\native\WindowsIsolationHost\bin\Release\net9.0-windows\CodexImSuite.WindowsIsolationHost.dll'
$dotnetPath = (Get-Command dotnet.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$nodePath = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$nodeHash = (Get-FileHash -LiteralPath $nodePath -Algorithm SHA256).Hash

& $dotnetPath build $fixtureProject --configuration Release --nologo -v minimal
if ($LASTEXITCODE -ne 0) { throw 'Windows AppContainer probe build failed.' }

$scratch = & $nodePath (Join-Path $PSScriptRoot 'development-path.mjs') scratch
if ($LASTEXITCODE -ne 0 -or !$scratch -or @($scratch).Count -ne 1) { throw 'No safe development scratch directory.' }
$runRoot = Join-Path $scratch ('windows-appcontainer-proof-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $runRoot | Out-Null
$modes = if ($Mode -eq 'All') { @('ReadWrite', 'ReadOnly', 'HostCrash', 'ManagedRunner', 'NativeHost', 'NodeClient', 'ProjectionOwner', 'WritebackSource', 'WritebackTransaction', 'NodeProjection', 'TurnSession', 'McpExchange', 'McpProduction', 'ToolDirectories', 'ToolRuntimes', 'AssetExport') } else { @($Mode) }
if ($Mode -eq 'All' -and $BlenderRuntimeRoot) { $modes += 'BlenderExport' }
$nodeModes = @('NodeClient', 'NodeProjection', 'TurnSession', 'McpExchange', 'McpProduction', 'ToolDirectories', 'ToolRuntimes', 'GitPython', 'AssetExport', 'BlenderExport')
if (@($modes | Where-Object { $_ -in $nodeModes }).Count -gt 0) {
    Push-Location -LiteralPath $suiteRoot
    try {
        & npm --workspace packages/contracts run build
        if ($LASTEXITCODE -ne 0) { throw 'Windows isolation contracts build failed.' }
        if ($modes -contains 'McpExchange' -or $modes -contains 'McpProduction') {
            & $nodePath packages/bridge-runtime/scripts/build-isolated-mcp.mjs
            if ($LASTEXITCODE -ne 0) { throw 'Windows isolated MCP worker build failed.' }
        }
        if ($modes -contains 'McpProduction') {
            & npm --workspace packages/mcp-unity-prefab run build
            if ($LASTEXITCODE -ne 0) { throw 'Bundled Prefab inventory MCP build failed.' }
        }
    } finally { Pop-Location }
}
$receipts = @()
foreach ($proofMode in $modes) {
    $fixtureRoot = Join-Path $runRoot $proofMode
    New-Item -ItemType Directory -Path $fixtureRoot | Out-Null
    if ($proofMode -in $nodeModes) {
        $receiptPath = Join-Path $fixtureRoot 'receipt.json'
        $probeEnvironment = @{
            CTI_WINDOWS_ISOLATION_HOST_DLL = $nativeHostDll
            CTI_WINDOWS_ISOLATION_DOTNET = $dotnetPath
            CTI_WINDOWS_ISOLATION_FIXTURE_DLL = $fixtureDll
            CTI_WINDOWS_ISOLATION_RECEIPT = $receiptPath
        }
        if ($proofMode -in @('ToolRuntimes', 'GitPython')) {
            $probeEnvironment['CTI_TEST_GIT_RUNTIME_ROOT'] = if ($verifyGit) { $GitRuntimeRoot } else { $null }
            $probeEnvironment['CTI_TEST_PYTHON_RUNTIME_ROOT'] = $PythonRuntimeRoot
        }
        if ($proofMode -eq 'BlenderExport') { $probeEnvironment['CTI_TEST_BLENDER_RUNTIME_ROOT'] = $BlenderRuntimeRoot }
        $probeEnvironment['CTI_TEST_WRITEBACK_OTHER_VOLUME_ROOT'] = $WritebackOtherVolumeRoot
        $previousEnvironment = @{}
        Push-Location -LiteralPath $suiteRoot
        try {
            foreach ($key in $probeEnvironment.Keys) {
                $previousEnvironment[$key] = [Environment]::GetEnvironmentVariable($key, 'Process')
                [Environment]::SetEnvironmentVariable($key, $probeEnvironment[$key], 'Process')
            }
            [string[]]$testFiles = if ($proofMode -in @('ToolRuntimes', 'GitPython')) { @('packages/bridge-runtime/src/__tests__/isolated-tool-runtimes.test.ts') }
                elseif ($proofMode -eq 'AssetExport') { @('packages/bridge-runtime/src/__tests__/isolated-asset-export.test.ts') }
                elseif ($proofMode -eq 'BlenderExport') { @('packages/bridge-runtime/src/__tests__/isolated-blender-export.test.ts') }
                elseif ($proofMode -eq 'ToolDirectories') { @('packages/bridge-runtime/src/__tests__/tool-directory-projection.test.ts') }
                elseif ($proofMode -eq 'McpProduction') { @('packages/bridge-runtime/src/__tests__/isolated-mcp-production.test.ts') }
                elseif ($proofMode -eq 'McpExchange') { @('packages/bridge-runtime/src/__tests__/isolated-mcp-exchange.test.ts') }
                elseif ($proofMode -eq 'TurnSession') { @('packages/bridge-runtime/src/__tests__/windows-isolation-turn.test.ts') }
                elseif ($proofMode -eq 'NodeProjection') { @('packages/bridge-runtime/src/__tests__/windows-isolation-projection.test.ts') }
                else { @('packages/contracts/src/__tests__/windows-isolation.test.ts', 'packages/bridge-runtime/src/__tests__/isolation-lease.test.ts', 'packages/bridge-runtime/src/__tests__/windows-isolation-client.test.ts') }
            & $nodePath --import tsx --import ./packages/bridge-core/src/__tests__/test-environment.ts --test @testFiles
            $proofExit = $LASTEXITCODE
        } finally {
            foreach ($key in $previousEnvironment.Keys) {
                [Environment]::SetEnvironmentVariable($key, $previousEnvironment[$key], 'Process')
            }
            Pop-Location
        }
        if (-not (Test-Path -LiteralPath $receiptPath -PathType Leaf)) { throw 'Node client probe has no receipt.' }
        $receipt = Get-Content -LiteralPath $receiptPath -Raw -Encoding UTF8 | ConvertFrom-Json
        $expectedCases = if ($proofMode -in @('ToolRuntimes', 'GitPython')) {
                if ($verifyGit) { @('CustomApiFileOnly', 'CustomApiPython', 'CustomApiGitPython', 'GitOnly', 'OverBudget', 'PreparationTimeout') }
                else { @('CustomApiFileOnly', 'CustomApiPython', 'OverBudget', 'PreparationTimeout') }
            }
            elseif ($proofMode -eq 'AssetExport') { @('Files', 'Zip', 'MissingOutput', 'ZipMismatch', 'Cancel') }
            elseif ($proofMode -eq 'BlenderExport') { @('GLB', 'GLTF') }
            elseif ($proofMode -eq 'ToolDirectories') { @('EmptyReadOnly', 'ChangedInventory', 'RedirectedDirectory', 'DirectoryQuota', 'CancelDirectoryCopy', 'LegacyProtocol') }
            elseif ($proofMode -eq 'McpProduction') { @('Api', 'Manifest', 'LocalAgent', 'PowerShell', 'Executable', 'MissingDeclaration', 'InstalledBundlePrimary', 'BundledPrefabInventory', 'ManagedUnityPrefabPreview', 'ChangedDefinition', 'CancelExecutor', 'ReadOnly', 'ReadOnlyApi', 'ReadOnlyManifest', 'ReadOnlyLocalAgent', 'ReadOnlyDenied', 'UnavailableDependencies', 'FailureNoReplay', 'LargeManifest', 'MissingArtifactApi', 'MissingArtifactManifest', 'MissingArtifactLocalAgent') }
            elseif ($proofMode -eq 'McpExchange') { @('Exchange', 'InvalidUtf8', 'IncompleteUtf8', 'InvalidStderr', 'OutputFlood', 'RpcError', 'Timeout', 'Detached', 'CancelRunning', 'InputConflict') }
            elseif ($proofMode -eq 'TurnSession') { @('SharedExecutor', 'DirectoryWriteback', 'WritebackPolicyDrift', 'WritebackInterruptedRecovery', 'WritebackRecoveryBeforeTerminal', 'WritebackRecoveryAfterTerminal', 'WritebackRecoveryReconcileTree', 'WritebackRecoveryBeforeLastUndo', 'WritebackRecoveryBeforePendingTerminal', 'ChangeReviewBlocked', 'Reuse', 'cancel-running', 'cancel-idle', 'timeout', 'ledger-conflict', 'nonzero-then-continue', 'ttl-idle', 'RetainRedirect', 'RetainActiveCallback', 'RetainReplacedRoot', 'RecoverBeforeRemoval', 'RecoverAfterRemoval', 'RecoverNativeReviewBeforeCommit', 'RecoverInterruptedCopy', 'RecoverBeforeDispatch', 'RetainInterruptedCommand', 'RetainAfterDispatch') }
            elseif ($proofMode -eq 'NodeProjection') { @('Normal', 'ReadOnly', 'ToolHash', 'Hardlink', 'ToolHardlink', 'Quota', 'CancelCopy', 'CancelRunning', 'LeaseExpiryRunning', 'ManifestConflict') }
            else { @('Normal', 'CancelRunning', 'CancelPreparation', 'PreparationFailure', 'LeaseConflict', 'CancelUnsettledPreparation', 'LeaseExpiryRunning') }
        $actualCases = @($receipt.results | ForEach-Object { $_.mode } | Sort-Object -Unique)
        if ($proofMode -eq 'TurnSession') {
            $reversalModes = @('WritebackReversal', 'WritebackReversalConflict', 'WritebackReversalReconcile')
            if ($WritebackOtherVolumeRoot) { $reversalModes += 'WritebackReversalCrossVolume' }
            $expectedCases += $reversalModes
            if (@($receipt.results | Where-Object { $_.mode -in $reversalModes -and $_.reversalVerified -eq $true }).Count -ne $reversalModes.Count) {
                throw 'TurnSession did not prove committed reversal, conflict refusal and journal-only reconciliation.'
            }
            $triageModes = @('WritebackReversalConflict', 'WritebackReversalReconcile', 'WritebackRecoveryBeforeLastUndo', 'WritebackRecoveryBeforePendingTerminal')
            if ($WritebackOtherVolumeRoot) { $triageModes += 'WritebackReversalCrossVolume' }
            if (@($receipt.results | Where-Object { $_.mode -in $triageModes -and $_.triageVerified -eq $true }).Count -ne $triageModes.Count) {
                throw 'TurnSession did not prove read-only observation of interrupted recovery and reversal.'
            }
            $manualClosureModes = @('WritebackRecoveryBeforeLastUndo', 'WritebackRecoveryBeforePendingTerminal', 'WritebackReversalConflict')
            if ($WritebackOtherVolumeRoot) { $manualClosureModes += 'WritebackManualClosureCrossVolume' }
            if (@($receipt.results | Where-Object { $_.mode -in $manualClosureModes -and $_.manualClosureVerified -eq $true }).Count -ne $manualClosureModes.Count) {
                throw 'TurnSession did not prove manual closure and interrupted receipt publication.'
            }
        }
        if ($proofMode -eq 'TurnSession' -and $WritebackOtherVolumeRoot) {
            $expectedCases += @('DirectoryWritebackCrossVolume', 'WritebackRecoveryCrossVolumeTree', 'WritebackManualClosureCrossVolume')
            if (@($receipt.results | Where-Object { $_.mode -in @('WritebackRecoveryCrossVolumeTree', 'WritebackReversalCrossVolume', 'WritebackManualClosureCrossVolume') -and $_.retentionArchiveVerified -eq $true }).Count -ne 3) {
                throw 'TurnSession did not prove retained-object archival and interrupted publication.'
            }
            if (@($receipt.results | Where-Object { $_.mode -eq 'DirectoryWritebackCrossVolume' -and $_.writebackCommitted -eq $true }).Count -ne 1 -or
                @($receipt.results | Where-Object { $_.mode -eq 'WritebackRecoveryCrossVolumeTree' -and $_.recoveryReconciled -eq $true }).Count -ne 1) {
                throw 'TurnSession did not prove both cross-volume commit and interrupted recovery.'
            }
        }
        if ($proofMode -eq 'McpExchange' -and $receipt.protocol -ne 'cti-isolated-mcp-exchange/v1') { throw 'Isolated MCP receipt has an invalid protocol.' }
        if ($proofMode -eq 'AssetExport' -and $receipt.protocol -ne 'cti-isolated-asset-export-proof/v1') { throw 'Isolated asset export receipt has an invalid protocol.' }
        if ($proofMode -eq 'BlenderExport' -and $receipt.protocol -ne 'cti-isolated-blender-export-proof/v1') { throw 'Blender export receipt has an invalid protocol.' }
        if ($proofMode -eq 'McpProduction' -and $receipt.protocol -ne 'cti-isolated-mcp-production/v1') { throw 'Production MCP receipt has an invalid protocol.' }
        if ($proofMode -eq 'ToolDirectories' -and ($receipt.protocol -ne 'cti-tool-directory-proof/v1' -or $receipt.isolationProtocol -ne 'cti-windows-isolation-host/v2')) { throw 'Tool directory receipt has an invalid protocol.' }
        if ($proofMode -in @('ToolRuntimes', 'GitPython')) {
            $requiredRuntimeCase = if ($verifyGit) { 'CustomApiGitPython' } else { 'CustomApiPython' }
            if ($receipt.protocol -ne 'cti-isolated-tool-runtimes-proof/v1' -or
                @($receipt.results | Where-Object { $_.mode -eq $requiredRuntimeCase -and $_.toolFiles -gt 128 -and $_.toolBytes -gt 50MB -and $_.projectionReclaimed }).Count -ne 1) {
                throw 'Tool runtime receipt lacks a verified reclaimed full portable installation.'
            }
        }
        if ($proofMode -eq 'McpProduction' -and @($receipt.results | Where-Object { $_.mode -eq 'LargeManifest' -and $_.toolFiles -gt 128 -and $_.requestBytes -gt 1048576 }).Count -ne 1) {
            throw 'Production MCP proof did not exercise the enlarged native dependency frame.'
        }
        if ($proofMode -eq 'TurnSession' -and @($receipt.results | Where-Object { $_.mode -in @('SharedExecutor', 'DirectoryWriteback') -and $_.writebackCommitted -eq $true }).Count -ne 2) {
            throw 'Turn session proof did not commit the approved test project writeback.'
        }
        if ($proofMode -eq 'TurnSession' -and @($receipt.results | Where-Object { $_.mode -in @('WritebackRecoveryBeforeTerminal', 'WritebackRecoveryReconcileTree') -and $_.recoveryReconciled -eq $true }).Count -ne 2) {
            throw 'TurnSession did not publish both revalidated recovery receipts.'
        }
        if ($proofMode -eq 'TurnSession' -and @($receipt.results | Where-Object { $_.mode -eq 'WritebackRecoveryBeforeLastUndo' -and $_.lastUndoGated -eq $true }).Count -ne 1) {
            throw 'TurnSession did not prove the final undo requires a durable pending receipt and cannot be inferred from it.'
        }
        if ($proofMode -eq 'TurnSession' -and @($receipt.results | Where-Object { $_.mode -eq 'WritebackRecoveryBeforePendingTerminal' -and $_.partialRecoveryPreserved -eq $true }).Count -ne 1) {
            throw 'TurnSession did not preserve partial recovery without a pending terminal.'
        }
        if ($proofExit -ne 0 -or -not $receipt.passed -or @($receipt.results).Count -ne $expectedCases.Count -or
            @(Compare-Object $expectedCases $actualCases).Count -ne 0 -or
            @($receipt.results | Where-Object { -not $_.passed -or $_.cleanupConfirmed -ne ($_.mode -notin @('CancelUnsettledPreparation', 'RetainActiveCallback')) }).Count -ne 0) {
            throw "Node client real-host acceptance failed: $receiptPath"
        }
        $receipts += [pscustomobject]@{ mode = $proofMode; receipt = $receiptPath; passed = $true }
        # Node tests own and clean their temporary fixtures; there is no root bin/node.exe here.
        continue
    }
    $proofArgs = @($fixtureDll, $fixtureRoot, $nodePath)
    if ($proofMode -eq 'ReadOnly') { $proofArgs += '--readonly' }
    if ($proofMode -eq 'HostCrash') { $proofArgs += '--crash-coordinator' }
    if ($proofMode -eq 'ManagedRunner') { $proofArgs += '--managed-runner' }
    if ($proofMode -eq 'NativeHost') { $proofArgs += @('--native-host', $nativeHostDll) }
    if ($proofMode -eq 'ProjectionOwner') { $proofArgs += '--projection-owner' }
    if ($proofMode -eq 'WritebackSource') { $proofArgs += '--writeback-source' }
    if ($proofMode -eq 'WritebackTransaction') { $proofArgs += '--writeback-transaction' }

    & $dotnetPath @proofArgs
    $proofExit = $LASTEXITCODE
    $receiptPath = Join-Path $fixtureRoot 'receipt.json'
    if (-not (Test-Path -LiteralPath $receiptPath -PathType Leaf)) {
        throw "Windows isolation probe has no receipt: $proofMode ($runRoot)"
    }
    $receipt = Get-Content -LiteralPath $receiptPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($proofExit -ne 0 -or -not $receipt.passed) {
        throw "Windows isolation probe failed: $proofMode ($receiptPath)"
    }
    if ($proofMode -eq 'ProjectionOwner') {
        $expectedCases = @('Normal', 'DeniedRoot', 'Junction', 'Hardlink', 'FileLimit', 'TotalLimit', 'EntryLimit', 'DepthLimit',
            'ToolHash', 'ToolEscape', 'Occupied', 'Cancelled', 'SourceBusy', 'DestinationLink', 'GrantCancelled', 'DisposedGrant',
            'GrantPartialCancelled', 'GrantJournalFailure', 'GrantFinalCancelled')
        $actualCases = @($receipt.results | ForEach-Object { $_.mode } | Sort-Object -Unique)
        if (@($receipt.results).Count -ne $expectedCases.Count -or @(Compare-Object $expectedCases $actualCases).Count -ne 0 -or
            @($receipt.results | Where-Object { $_.passed -ne $true }).Count -ne 0) {
            throw 'Projection owner proof is missing required successful cases.'
        }
    }
    $receipts += [pscustomobject]@{ mode = $proofMode; receipt = $receiptPath; passed = $true }
    if ($proofMode -in @('WritebackSource', 'WritebackTransaction')) {
        $expectedCases = if ($proofMode -eq 'WritebackTransaction') { @('MixedCommit', 'CollisionRollback', 'NestedRollback', 'TypeChangeRollback', 'JournalCollision', 'ExpiredClaim', 'DirectoryRemovalCommit', 'DirectoryConversionCommit', 'DirectoryConversionRollback', 'DirectoryIncompleteSelection', 'DirectoryUnexpectedChild', 'CrashBeforeFirstIntent', 'CrashBeforeMutation', 'CrashAfterEditBeforeStep', 'CrashAfterEdit', 'CrashAfterMove', 'CrashAfterCreate', 'CrashAfterCreateConcurrent', 'CrashAfterCreateNamedStream', 'CrashAfterCreateUnknownIdentity', 'CrashAfterNested', 'CrashAfterNestedConflict', 'CrashAfterUnattemptedChild', 'CrashAfterConversion', 'CrashTamperedPrepared', 'CrashRecoveryAlreadyStarted', 'CrashDirectoryBeforeParent', 'CrashDirectoryAfterMove', 'CrashDirectoryAfterConversion', 'CrashDirectoryRetainedConflict') }
        else { @('SourcePinned', 'SameLengthConflict', 'IdentityConflict', 'AncestorIdentityConflict', 'OccupiedAddition', 'DestructiveDirectory', 'UnselectedChild', 'VirtualParent', 'ProtectedOrAliased', 'HardLink', 'RedirectedParent',
            'CandidateAndBeforePinned', 'CandidateBlobChanged', 'CandidateLeaseChanged', 'CandidatePlanMismatch', 'CandidateHardLink') }
        if (@($receipt.results).Count -ne $expectedCases.Count -or
            @(Compare-Object $expectedCases @($receipt.results | ForEach-Object { $_.mode })).Count -ne 0 -or
            @($receipt.results | Where-Object { $_.passed -ne $true }).Count -ne 0) {
            throw "$proofMode proof is missing required successful cases."
        }
        continue
    }

    # Remove only our verified executable copy after the job has reaped descendants.
    # Retain inputs, ACL fixtures and receipts. Never recursively remove a workspace.
    $copiedNode = if ($proofMode -eq 'ProjectionOwner') { Join-Path $fixtureRoot 'Normal\projection\bin\node.exe' }
        else { Join-Path $fixtureRoot 'bin\node.exe' }
    for ($cleanupAttempt = 0; ; $cleanupAttempt++) {
        $copiedInfo = Get-Item -LiteralPath $copiedNode
        for ($proofParent = $copiedInfo.Directory; $null -ne $proofParent; $proofParent = $proofParent.Parent) {
            if (($proofParent.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
                throw 'Executable fixture parent was redirected; preserve it for investigation.'
            }
        }
        if (($copiedInfo.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 -or
            (Get-FileHash -LiteralPath $copiedNode -Algorithm SHA256).Hash -ne $nodeHash) {
            throw 'Executable fixture changed; preserve it for investigation.'
        }
        try { Remove-Item -LiteralPath $copiedNode -Force -ErrorAction Stop; break }
        catch [System.IO.IOException] {
            if ($cleanupAttempt -ge 30) { throw }
            # Job membership is already empty; Windows may briefly retain its image mapping.
            # Retry only this byte-verified owned file, rechecking the path on every attempt.
            Start-Sleep -Milliseconds 100
        }
    }
}

$summaryPath = Join-Path $runRoot 'summary.json'
$summary = [pscustomobject]@{
    proofVersion = 1
    checkedAt = [DateTimeOffset]::UtcNow.ToString('o')
    mode = $Mode
    passed = $true
    nodeSha256 = $nodeHash
    receipts = $receipts
    productionExecutorIntegrated = $false
    productionMcpRoutesVerified = ($modes -contains 'McpProduction')
    productionPythonVerified = ($modes -contains 'ToolRuntimes' -or $modes -contains 'GitPython')
    productionGitPythonVerified = $verifyGit
    externalNetworkVerified = $false
}
$summary | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $summaryPath -Encoding UTF8
Write-Host "Windows AppContainer acceptance passed: $summaryPath"
