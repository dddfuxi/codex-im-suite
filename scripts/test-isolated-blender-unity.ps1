param(
    [Parameter(Mandatory = $true)][string]$BlenderReceipt,
    [Parameter(Mandatory = $true)][string]$UnityExecutable
)

$ErrorActionPreference = 'Stop'
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

$receiptPath = (Resolve-Path -LiteralPath $BlenderReceipt).Path
$receipt = Get-Content -LiteralPath $receiptPath -Raw -Encoding UTF8 | ConvertFrom-Json
if ($receipt.protocol -ne 'cti-isolated-blender-export-proof/v1' -or !$receipt.passed -or @($receipt.results).Count -ne 2) {
    throw 'A successful BlenderExport receipt is required.'
}
$unity = (Resolve-Path -LiteralPath $UnityExecutable).Path
if ([IO.Path]::GetFileName($unity) -ine 'Unity.exe') { throw 'Provide the full path to Unity.exe.' }
$build = (Get-Item -LiteralPath $unity).VersionInfo.ProductVersion
if ($build -notmatch '^(\d+\.\d+\.\d+f\d+)') { throw 'Cannot identify the Unity Editor release.' }
$version = $Matches[1]
$nodePath = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$scratch = & $nodePath (Join-Path $PSScriptRoot 'development-path.mjs') scratch
if ($LASTEXITCODE -ne 0 -or !$scratch -or @($scratch).Count -ne 1) { throw 'No safe development scratch directory.' }
$project = Join-Path $scratch ('isolated-blender-unity-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $project | Out-Null
New-Item -ItemType Directory -Path "$project/Assets/Editor", "$project/ProjectSettings", "$project/Packages" | Out-Null
[IO.File]::WriteAllText("$project/ProjectSettings/ProjectVersion.txt", "m_EditorVersion: $version`n")
[IO.File]::WriteAllText("$project/Packages/manifest.json", '{"dependencies":{"com.unity.modules.imgui":"1.0.0"}}')
Copy-Item -LiteralPath "$PSScriptRoot/__tests__/fixtures/isolated-blender-unity/IsolatedBlenderImportProof.cs" -Destination "$project/Assets/Editor"

foreach ($format in @('GLB', 'GLTF')) {
    $row = @($receipt.results | Where-Object { $_.mode -ceq $format -and $_.passed -and $_.cleanupConfirmed })
    if ($row.Count -ne 1 -or @($row[0].outputs.PSObject.Properties).Count -ne 2) { throw 'Missing verified export pair.' }
    $assets = Join-Path (Split-Path -Parent $receiptPath) $format.ToLowerInvariant()
    $meshCount = 0
    $textureCount = 0
    foreach ($item in $row[0].outputs.PSObject.Properties) {
        if ($item.Name -ceq 'unity/Model/asset.fbx') { $meshCount++ }
        elseif ($item.Name -cmatch '^unity/Textures/[a-zA-Z0-9][a-zA-Z0-9._-]*\.png$') { $textureCount++ }
        else { throw 'Unexpected export file.' }
        if ($item.Value -cnotmatch '^[0-9a-f]{64}$') { throw 'Invalid output digest.' }
        $src = Join-Path $assets $item.Name
        if ((Get-FileHash -LiteralPath $src -Algorithm SHA256).Hash -ine $item.Value) { throw 'Export file digest changed.' }
        $dest = Join-Path "$project/Assets/$format" $item.Name
        New-Item -ItemType Directory -Path (Split-Path -Parent $dest) -Force | Out-Null
        Copy-Item -LiteralPath $src -Destination $dest
    }
    if ($meshCount -ne 1 -or $textureCount -ne 1) { throw 'Export pair is incomplete.' }
}

$log = Join-Path $project 'Editor.log'
$process = Start-Process -FilePath $unity -ArgumentList @('-batchmode', '-nographics', '-quit',
    '-projectPath', ('"' + $project + '"'), '-logFile', ('"' + $log + '"'), '-executeMethod', 'IsolatedBlenderImportProof.Run') -PassThru -WindowStyle Hidden
if (!$process.WaitForExit(240000)) {
    Stop-Process -Id $process.Id -ErrorAction SilentlyContinue
    throw "Unity import timed out; see $log"
}
$reportPath = Join-Path $project 'unity-import-report.json'
if ($process.ExitCode -ne 0 -or !(Test-Path -LiteralPath $reportPath -PathType Leaf)) {
    throw "Unity import failed (exit=$($process.ExitCode)); see $log"
}
$report = Get-Content -LiteralPath $reportPath -Raw -Encoding UTF8 | ConvertFrom-Json
if (!$report.passed -or @($report.models).Count -ne 2) { throw "Unity import receipt is incomplete: $reportPath" }
Write-Output "Unity Blender import acceptance passed: $reportPath"
