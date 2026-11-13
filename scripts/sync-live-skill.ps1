param(
    [switch]$NoForceUpdate,
    [switch]$ControlPanelOnly,
    [switch]$NativeImageArtifactsOnly,
    [string]$PreparedNativeImages,
    [switch]$FeishuPresentationOnly,
    [string]$PreparedFeishuPresentation
)

$ErrorActionPreference = 'Stop'
. (Join-Path (Split-Path -Parent $MyInvocation.MyCommand.Path) 'shared.ps1')

$suiteRoot = Get-SuiteRoot
if ($FeishuPresentationOnly) {
    if ($ControlPanelOnly -or $NativeImageArtifactsOnly -or $PreparedNativeImages) { throw 'Select only one narrow deployment mode' }
    $patchScript = Join-Path $suiteRoot 'scripts\sync-live-feishu-presentation.mjs'
    if ($PreparedFeishuPresentation) { & node $patchScript apply $PreparedFeishuPresentation }
    else { & node $patchScript prepare }
    if ($LASTEXITCODE -ne 0) { throw 'Feishu presentation deployment failed' }
    return
}
if ($PreparedFeishuPresentation) { throw 'PreparedFeishuPresentation requires FeishuPresentationOnly' }
if ($NativeImageArtifactsOnly) {
    if ($ControlPanelOnly) { throw 'Select only one narrow deployment mode' }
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

if (-not $ControlPanelOnly) {
    Clear-RunningProcessInPathForUpdate -Roots @($liveRuntime, $liveCore, $portableDir) -Purpose 'sync live skill' -NoForceUpdate:$NoForceUpdate
}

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
        [string]$ReleaseRunId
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
    $path = Join-Path $PanelRoot 'control-panel-deployment-receipt.json'
    $receipt | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $path -Encoding UTF8
    return $path
}

function Invoke-ControlPanelOnlySync {
    # Restrict publish cleanup to a child of the suite's artifact directory. A
    # custom output must never point at a live runtime, source tree or drive root.
    $artifactRoot = [System.IO.Path]::GetFullPath((Join-Path $suiteRoot 'release\artifacts')).TrimEnd('\', '/')
    $script:builtPanelDir = [System.IO.Path]::GetFullPath($builtPanelDir).TrimEnd('\', '/')
    if (-not $builtPanelDir.StartsWith($artifactRoot + [System.IO.Path]::DirectorySeparatorChar, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "control-panel-only publish output must be a child of $artifactRoot"
    }

    Write-Host 'control-panel-only: build suite control-panel web and publish'
    Invoke-ControlPanelWebBuild -Path (Join-Path $suiteControlPanel 'web')
    Invoke-ControlPanelPublish -OutputDir $builtPanelDir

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

    # Only after a successful build may the live panel process be stopped. The
    # runtime and core roots are deliberately absent from this process-lock check.
    Clear-RunningProcessInPathForUpdate -Roots @($livePanelDir, $builtPanelDir) -Purpose 'control panel only deployment' -NoForceUpdate:$NoForceUpdate

    $backupRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("codex-im-suite-panel-backup-" + [guid]::NewGuid().ToString('N'))
    $hasPreviousPanel = Test-Path -LiteralPath $livePanelDir
    if ($hasPreviousPanel) {
        Copy-PathContent -Source $livePanelDir -Target $backupRoot
    }
    try {
        Copy-ExistingDirectory -Source $builtPanelDir -Target $livePanelDir

        foreach ($legacyPath in @(
                (Join-Path $livePanelDir 'ClaudeToImControlPanel.exe'),
                (Join-Path $livePanelDir 'ClaudeToImControlPanel.pdb'))) {
            if (Test-Path -LiteralPath $legacyPath) {
                Remove-Item -LiteralPath $legacyPath -Force
            }
        }

        $receiptPath = Write-ControlPanelDeploymentReceipt `
            -PanelRoot $livePanelDir `
            -SourceHash $sourceHash `
            -PreviousHash $previousHash `
            -BackupRoot $(if ($hasPreviousPanel) { $backupRoot } else { $null }) `
            -ReleaseRunId $env:CTI_RELEASE_RUN_ID
        Write-Host "control-panel-only deployment complete: $livePanelDir"
        Write-Host "control-panel-only receipt: $receiptPath"
        if ($hasPreviousPanel) { Write-Host "control-panel-only previous panel backup: $backupRoot" }
    }
    catch {
        Write-Warning "control-panel-only deployment failed; restoring previous panel: $($_.Exception.Message)"
        if ($hasPreviousPanel) {
            Copy-PathContent -Source $backupRoot -Target $livePanelDir
        } elseif (Test-Path -LiteralPath $livePanelDir) {
            Remove-PathForUpdate -Path $livePanelDir -Purpose 'control panel only rollback'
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

Invoke-ControlPanelWebBuild -Path (Join-Path $suiteControlPanel 'web')
Invoke-ControlPanelPublish -OutputDir $builtPanelDir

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
