#requires -Version 7.2
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('Status','Publish','Check','Apply','Idle','Watch','Rollback','Cancel','Preview','Stable','AutoOn','AutoOff','Verify','Kick')][string]$Action,
    [string]$PackageRoot, [string]$ExpectedManifestHash
)
$ErrorActionPreference='Stop'
$utf8=[Text.UTF8Encoding]::new($false,$true)
$OutputEncoding=$utf8
[Console]::InputEncoding=$utf8
[Console]::OutputEncoding=$utf8
. (Join-Path $PSScriptRoot 'live-reviewed-deployment.ps1')
. (Join-Path $PSScriptRoot 'suite-update-lifecycle.ps1')
$profileDir=[Environment]::GetFolderPath('UserProfile')
$stateRoot=Join-Path $profileDir '.claude-to-im'
$runtimeRoot=Join-Path $profileDir '.codex/skills/claude-to-im'
$storeRoot=Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'CodexImSuite/updates'
if (($env:CTI_HOME -and (![IO.Path]::IsPathFullyQualified($env:CTI_HOME) -or [IO.Path]::GetFullPath($env:CTI_HOME).TrimEnd('\','/') -ine $stateRoot)) -or
    ($Action -ne 'Publish' -and $PackageRoot)) { throw '仅支持本机默认安装及其状态目录。' }
$env:CTI_HOME=$stateRoot
$daemonFile=Join-Path $runtimeRoot 'dist/daemon.mjs'
$panelExe=Join-Path $runtimeRoot 'dist/control-panel/CodexImSuiteControlPanel.exe'
$protectedPaths=@{'workflow-ledger'=Join-Path $stateRoot 'runtime/workflow-runs.json'
    'installed-windows-supervisor'=Join-Path $runtimeRoot 'scripts/supervisor-windows.ps1'}
$journal=Join-Path $storeRoot 'catalog.dpapi'
$entropy=$utf8.GetBytes("codex-im-suite/updater/v1|$runtimeRoot|$stateRoot")
$engine=Join-Path $PSScriptRoot 'suite-update-engine.ps1'
$entry=$PSCommandPath
$cliPolicy=& $engine -CliPolicy
function Read-Catalog {
    if (!(Assert-SafePath $journal $true $true)) {
        return @{schema='suite-catalog/v1';channel='preview';automatic=$false;stable=$null;preview=$null;history=@();pending='';message='尚未发布已验证的更新包。'}
    }
    $cipher=[Convert]::FromBase64String((Read-SafeText $journal 1048576))
    $plain=[Security.Cryptography.ProtectedData]::Unprotect($cipher,$entropy,[Security.Cryptography.DataProtectionScope]::CurrentUser)
    $c=ConvertFrom-Json -InputObject $utf8.GetString($plain) -AsHashtable -Depth 20
    if ($c.schema -cne 'suite-catalog/v1' -or $c.channel -cnotin @('preview','stable') -or $c.automatic -isnot [bool] -or $c.history -isnot [array]) { throw '受信版本记录损坏。' }
    return $c
}
function Save-UpdateFile([string]$file,[string]$content) {
    Assert-SafePath $file $true $true | Out-Null
    $tmp=Join-Path $storeRoot ([Guid]::NewGuid().ToString('N')+'.tmp')
    $s=[IO.File]::Open($tmp,'CreateNew','Write','None')
    try { $s.Write($utf8.GetBytes($content)); $s.Flush($true) } finally { $s.Dispose() }
    [IO.File]::Move($tmp,$file,$true)
}
function Get-Candidate {
    $offer=$catalog[$catalog.channel]
    if ($offer -and (!$catalog.history.Count -or [version]$offer.version -gt [version]$catalog.history[-1].version)) { return $offer }
}
function Save-Catalog {
    if (!(Assert-SafePath $storeRoot $false $true)) { New-SafeDirectory ([Environment]::GetFolderPath('LocalApplicationData')) $storeRoot }
    $bytes=$utf8.GetBytes(($catalog|ConvertTo-Json -Compress -Depth 16))
    $cipher=[Security.Cryptography.ProtectedData]::Protect($bytes,$entropy,[Security.Cryptography.DataProtectionScope]::CurrentUser)
    Save-UpdateFile $journal ([Convert]::ToBase64String($cipher))
    # Display only: never trust this projection for update decisions.
    $current=$catalog.history[-1]
    $offer=Get-Candidate
    $view=@{current=$current.version;available=$offer.version;channel=$catalog.channel;pending=[bool]$catalog.pending;interrupted=[bool]$catalog.transition;daemon=$current.daemon;panel=$current.panel}
    try { Save-UpdateFile (Join-Path $storeRoot 'display.json') ($view|ConvertTo-Json -Compress) }
    catch { [Console]::Error.WriteLine('版本摘要未刷新，以更新中心的受信记录为准。') }
}
function Get-ArgsForPackage($release) {
    if (!$release -or $release.hash -cnotmatch '\A[a-f0-9]{64}\z') { throw '没有可以执行的已批准版本。' }
    $hash=$release.hash
    return @{InstallRoot=$runtimeRoot;PackageRoot=Join-Path $storeRoot "packages/$hash";BackupRoot=Join-Path $storeRoot "backups/$hash";ExpectedManifestHash=$hash}
}
function Assert-Selected($release) {
    if (!$release -or ($ExpectedManifestHash -and $ExpectedManifestHash -cne $release.hash)) { throw '版本已变化，请刷新后重试。' }
}
function Add-ApprovedPackage {
    if (!$PackageRoot -or ![IO.Path]::IsPathFullyQualified($PackageRoot) -or $ExpectedManifestHash -cnotmatch '\A[a-f0-9]{64}\z') { throw '需提供已审核的绝对目录和清单摘要。' }
    $a=Get-ArgsForPackage @{hash=$ExpectedManifestHash}
    $dest=$a.PackageRoot
    $a.PackageRoot=$PackageRoot
    & $engine -Action Check @a | Out-Null
    $manifestFile=Join-Path $PackageRoot 'manifest.json'
    $manifestText=Read-SafeText $manifestFile 262144
    if ([Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($utf8.GetBytes($manifestText))).ToLowerInvariant() -cne $ExpectedManifestHash) { throw '清单发生变化。' }
    $m=ConvertFrom-Json -InputObject $manifestText -AsHashtable -Depth 10
    # A CLI directory alone cannot change what the SDK executes. New pairs must
    # first be qualified in the runtime resolver and here, as one release.
    $cliItems=@($m.files | Where-Object { $_.path.StartsWith('desktop-cli/') })
    $changedDaemon=[bool]($m.files | Where-Object { $_.path -ceq 'dist/daemon.mjs' -and $_.after -cne $_.before })
    if ($cliItems.Count) {
        $sdk=Read-SafeText (Join-Path $runtimeRoot 'node_modules/@openai/codex-sdk/package.json') 131072 | ConvertFrom-Json
        # Check already pinned every path and hash. Never publish a new single-file
        # CLI package, even under a legacy version number.
        if ($cliItems.Count -ne $cliPolicy.pins.Count -or $sdk.name -cne '@openai/codex-sdk' -or
            $sdk.version -cne $cliPolicy.sdk -or !$changedDaemon) {
            throw 'CLI 必须与已验证的 SDK 和 Bridge 版本一起升级。'
        }
    } elseif ($changedDaemon -and [version]$m.version -ge [version]'3.1.0' -and
        (!$catalog.history[-1].cliBundle -or !(Test-ManagedPair $catalog.history[-1]))) {
        throw '首次升级至新版 Bridge 必须包含完整的 Codex CLI 组件。'
    }
    $prev=$catalog[$m.channel]
    if (($prev -and [version]$m.version -le [version]$prev.version) -or ($catalog.history.Count -and [version]$m.version -le [version]$catalog.history[-1].version)) { throw '每次发布必须提升版本号，降级请走回退。' }
    if ($catalog.pending -or $catalog.transition) { throw '有尚未完成的升级。' }
    if (!(Assert-SafePath $storeRoot $false $true)) { New-SafeDirectory ([Environment]::GetFolderPath('LocalApplicationData')) $storeRoot }
    New-SafeDirectory $storeRoot (Join-Path $storeRoot 'packages')
    $components=@()
    $stage=Join-Path $storeRoot ('publishing-'+[Guid]::NewGuid().ToString('N'))
    New-SafeDirectory $storeRoot $stage
    Copy-NewFile $manifestFile (Join-Path $stage 'manifest.json')
    foreach ($item in $m.files) {
        if ($item.after -cne $item.before) {
            $components+=if ($item.path -ceq 'dist/daemon.mjs' -or $item.path -cin $cliPolicy.fleet.pins.Keys) {'Bridge'} elseif ($item.path.StartsWith('desktop-cli/')) {'Codex CLI'} else {'控制面板'}
        }
        if (!$item.after) { continue }
        $to=Join-Path $stage ('payload/'+$item.path)
        New-SafeDirectory $stage ([IO.Path]::GetDirectoryName($to))
        Copy-NewFile (Join-Path $PackageRoot ('payload/'+$item.path)) $to
    }
    if (!$components.Count) { throw '没有可安装的变化。' }
    $a.PackageRoot=$stage
    & $engine -Action Check @a | Out-Null
    if (!(Assert-SafePath $dest $false $true)) { [IO.Directory]::Move($stage,$dest) }
    $a.PackageRoot=$dest
    & $engine -Action Check @a | Out-Null
    $catalog[$m.channel]=@{version=$m.version;hash=$ExpectedManifestHash;channel=$m.channel;notes=$m.notes;components=@($components|Sort-Object -Unique);publishedAt=[DateTimeOffset]::UtcNow.ToString('o')}
    $catalog.message="已批准 $($m.version)，安装前会再校验本机版本。"
    Save-Catalog
}

function Test-ManagedPair($record) {
    if ($record.supervisor -and (Get-SafeHash $protectedPaths['installed-windows-supervisor'] $true) -cne $record.supervisor) { return $false }
    if (!$record.cli) { return !$record.cliBundle }
    $sdk=Read-SafeText (Join-Path $runtimeRoot 'node_modules/@openai/codex-sdk/package.json') 131072 | ConvertFrom-Json
    if ($record.cli -cne $cliPolicy.version -or $sdk.version -cne $cliPolicy.sdk) { return $false }
    # A historic single-executable receipt remains verifiable after rollback.
    # Later panel-only releases inherit the last installed CLI's actual contract.
    if ($record.cliBundle -and $sdk.name -cne '@openai/codex-sdk') { return $false }
    foreach ($file in $cliPolicy.pins.Keys) {
        if (!$record.cliBundle -and $file -cne $cliPolicy.entrypoint) { continue }
        if ((Get-SafeHash (Join-Path $runtimeRoot $file) $true) -cne $cliPolicy.pins[$file]) { return $false }
    }
    return $true
}
function Get-StatusView {
    $offer=Get-Candidate
    $current=$catalog.history[-1]
    $daemon=Get-SafeHash $daemonFile
    $panel=Get-SafeHash $panelExe
    $sdk=(Read-SafeText (Join-Path $runtimeRoot 'node_modules/@openai/codex-sdk/package.json') 131072 | ConvertFrom-Json).version
    $cli=(Read-SafeText (Join-Path $runtimeRoot 'node_modules/@openai/codex-win32-x64/package.json') 131072 | ConvertFrom-Json).version -replace '-win32-x64$',''
    $pair=Test-ManagedPair $current
    if ($current.cli) { $cli=if ($pair) { $current.cli } else { '未确认' } }
    $matches=!$current -or ($current.daemon -ceq $daemon -and $current.panel -ceq $panel -and $pair)
    $health='服务未就绪'
    try { if ((Get-BridgeProof).healthy) { $health='Bridge 在线 · 飞书已连接' } } catch {}
    if (!$matches) { $health='已安装文件与回执不符' }
    if ($catalog.transition) { $health='切换中或上次更新被中断' }
    $busy=Get-UpdateBusyReason (($offer.components -contains '控制面板') -or (!$offer -and ($current.components -contains '控制面板')))
    $summary=if ($busy -and !$catalog.transition) { $busy } else { $catalog.message }
    if ($catalog.transition) { $offer=$null }
    $pending=if ($catalog.pending) { '等待空闲' } else { '' }
    $rollback=if ($catalog.history.Count -gt 1) { $catalog.history[-2].version } else { '更新前的版本' }
    return [ordered]@{
        current=if ($current -and $matches) { $current.version } else { '未纳管 · '+$daemon.Substring(0,8) }
        channel=$catalog.channel; automatic=$catalog.automatic; available=[string]$offer.version
        availableHash=[string]$offer.hash; currentHash=[string]$current.hash; transition=[bool]$catalog.transition
        components=@(if ($offer) { $offer.components } elseif ($current) { $current.components })
        notes=if ($offer) { $offer.notes } else { [string]$current.notes }; installedAt=[string]$current.installedAt
        canRollback=[bool]($matches -and $current -and !$catalog.transition); rollbackVersion=$rollback; pending=$pending; busy=[bool]$busy
        health=$health; daemonHash=$daemon.Substring(0,12); panelHash=$panel.Substring(0,12);sdk=$sdk;cli=$cli;message=$summary
    }
}
function Invoke-Switch([bool]$undo) {
    # Open the fence before checking secondary commands and process ownership.
    # Child starts check it while holding their own per-root lifecycle mutex.
    $installation=[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($utf8.GetBytes($runtimeRoot.ToUpperInvariant()))).ToLowerInvariant()
    $created=$false
    $fence=[Threading.Mutex]::new($false,"Global\CodexImSuite.Bridge.Update.$installation",[ref]$created)
    try {
        if (!$created) { throw '此安装目录正在切换版本。' }
        Invoke-FencedSwitch $undo
    } finally { $fence.Dispose() }
}
function Invoke-FencedSwitch([bool]$undo) {
    $release=if ($undo) { $catalog.history[-1] } else { Get-Candidate }
    Assert-Selected $release
    # Older daemons cannot enforce per-chat restrictions. A corrupt file must never
    # be treated as no restrictions, even during an explicit downgrade.
    if ($undo -and [version]$release.version -ge [version]'3.0.0' -and
        ($catalog.history.Count -lt 2 -or [version]$catalog.history[-2].version -lt [version]'3.0.0')) {
        $groupFile=Join-Path $stateRoot 'data/feishu-group-permissions.json'
        if (Assert-SafePath $groupFile $true $true) {
            $limits=Read-SafeText $groupFile 4194304
            if ($limits -cnotmatch '\A\s*\{\s*"protocol"\s*:\s*"cti-feishu-group-permissions/v1"\s*,\s*"groups"\s*:\s*\[\s*\]\s*\}\s*\z') {
                throw '目标版本不能执行群聊限制。请先在本机权限页核对并显式恢复继承，或使用支持群策略的版本。'
            }
        }
    }
    if ($catalog.transition) { throw '上次切换未结束，须先核对原回执。' }
    $a=Get-ArgsForPackage $release
    $prior=$catalog.history[-1]
    if ($prior -and ($prior.daemon -cne (Get-SafeHash $daemonFile) -or $prior.panel -cne (Get-SafeHash $panelExe) -or !(Test-ManagedPair $prior))) {
        throw '安装基线与上次验收不一致，请核对变化。'
    }
    $hasPanel=$release.components -contains '控制面板'
    $panelOnly=$hasPanel -and $release.components.Count -eq 1
    $preflight=if ($undo) { 'Verify' } else { 'Check' }
    $change=if ($undo) { 'Rollback' } else { 'Apply' }
    $verify=if ($undo) { 'VerifyRollback' } else { 'Verify' }
    & $engine -Action $preflight @a | Out-Null
    # The engine has checked the exact script pair and full closure, including
    # on offline rollback. Other versions keep the supervisor protected.
    $fleetSwitch=$release.version -ceq $cliPolicy.fleet.version
    $old=Get-BridgeProof
    if (!$old.healthy) { throw '当前运行实例未通过身份和健康检查。' }
    $reason=Get-UpdateBusyReason $hasPanel
    if ($reason) { throw $reason }
    $before=Get-SafeHash $daemonFile
    $wasApplied=$false
    $restored=$false
    $stopped=$false
    $catalog.transition=@{hash=$release.hash;action=$change;started=[DateTimeOffset]::UtcNow.ToString('o')}
    $catalog.pending=''
    $catalog.message='正在切换版本，请保留更新中心。'
    Save-Catalog
    try {
        if (!$panelOnly) {
            Invoke-BridgeLifecycle stop
            Assert-BridgeStopped
            $stopped=$true
        }
        $reason=Get-UpdateBusyReason $hasPanel
        if ($reason) { throw $reason }
        $protected=Get-UpdateProtection $fleetSwitch
        & $engine -Action $change @a | Out-Null
        $wasApplied=$true
        & $engine -Action $verify @a | Out-Null
        if (!$panelOnly) { Assert-BridgeStopped }
        if ((Get-UpdateProtection $fleetSwitch) -cne $protected) { throw '用户数据或生命周期文件在切换中被改动。' }
        $after=Get-SafeHash $daemonFile
        $panel=Get-SafeHash $panelExe
        if ($panelOnly) {
            $proof=Get-BridgeProof
            if (!$proof.healthy -or $old.pid -ne $proof.pid -or $old.supervisor -ne $proof.supervisor -or $before -cne $after) { throw '面板更新期间服务实例发生变化。' }
        } else {
            $stopped=$false
            Invoke-BridgeLifecycle start
            $proof=Wait-UpdateHealth $old
        }
        & $engine -Action $verify @a | Out-Null
        if ((Get-SafeHash $daemonFile) -cne $after) { throw '启动后安装文件变化。' }
        $stamp=[DateTimeOffset]::UtcNow.ToString('o')
        $receipt=@{schema='suite-active/v1';action=$change;version=$release.version;hash=$release.hash;before=$before;after=$after;panel=$panel;previous=$old;active=$proof;protected=$protected;verifiedAt=$stamp}
        if ($fleetSwitch) { $receipt.supervisor=Get-SafeHash $protectedPaths['installed-windows-supervisor'] }
        Write-NewJson (Join-Path $storeRoot ('health-'+[Guid]::NewGuid().ToString('N')+'.json')) $receipt
        if ($undo) {
            $catalog.history=@($catalog.history | Select-Object -SkipLast 1)
            $catalog.automatic=$false
            $catalog.message='已回退并核验服务。自动更新已暂停。'
        } else {
            $record=$release.Clone()
            $record.daemon=$after
            $record.panel=$panel
            $record.supervisor=if ($fleetSwitch) { $receipt.supervisor } else { $prior.supervisor }
            $record.installedAt=$stamp
            $record.cli=$catalog.history[-1].cli
            $record.cliBundle=[bool]$catalog.history[-1].cliBundle
            $m=Read-SafeText (Join-Path $a.PackageRoot 'manifest.json') 262144 | ConvertFrom-Json
            foreach ($f in $m.files) {
                if ($f.path -ceq $cliPolicy.entrypoint) {
                    $record.cli=$cliPolicy.version
                    $record.cliBundle=[version]$release.version -ge [version]'3.1.0'
                }
            }
            $catalog.history+=@($record)
            $catalog.message=if ($panelOnly) { '面板已更新，Bridge 保持在线。重新打开主面板即可使用。' } else { '已安装并确认新进程、心跳、飞书连接与计划服务。' }
        }
        if (!(Test-ManagedPair $catalog.history[-1])) { throw '安装后的 SDK / CLI 组合不匹配。' }
        $catalog.transition=$null
        Save-Catalog
        return $receipt
    } catch {
        $failure=$_
        $catalog.automatic=$false
        try {
            if (!$stopped -and !$panelOnly) {
                try { Assert-BridgeStopped; $stopped=$true } catch {
                    $identity=Get-BridgeProof
                    if ($identity.pid -eq $old.pid -and !$wasApplied) { $restored=$true }
                    elseif ($wasApplied -and !(Get-UpdateBusyReason $hasPanel)) { Invoke-BridgeLifecycle stop; Assert-BridgeStopped; $stopped=$true }
                }
            }
            if ($stopped -or $panelOnly) {
                if (!$panelOnly) { Assert-BridgeStopped }
                elseif (Get-UpdateBusyReason $true) { throw '面板或任务已开始使用。' }
                if ($wasApplied -and !$undo) {
                    & $engine -Action Rollback @a | Out-Null
                    & $engine -Action VerifyRollback @a | Out-Null
                } elseif ($wasApplied -and $undo) {
                    # The previous version did not restart. Reinstall the exact saved
                    # working release; do not consult the channel or a newer offer.
                    $last=Get-ChildItem -LiteralPath $a.BackupRoot -Directory | Sort-Object Name | Select-Object -Last 1
                    $recovery=Join-Path $storeRoot ('restore-'+[Guid]::NewGuid().ToString('N'))
                    New-SafeDirectory $storeRoot $recovery
                    Copy-NewFile (Join-Path $last.FullName 'manifest.json') (Join-Path $recovery 'manifest.json')
                    if ((Get-SafeHash (Join-Path $recovery 'manifest.json')) -cne $release.hash) { throw '回退备份清单无法核验。' }
                    $manifest=Read-SafeText (Join-Path $recovery 'manifest.json') 262144 | ConvertFrom-Json
                    foreach ($f in $manifest.files) {
                        if (!$f.after) { continue }
                        $target=Join-Path $recovery ('payload/'+$f.path)
                        New-SafeDirectory $recovery ([IO.Path]::GetDirectoryName($target))
                        Copy-NewFile (Join-Path $last.FullName ('after/'+$f.path)) $target
                    }
                    $a.PackageRoot=$recovery
                    & $engine -Action Apply @a | Out-Null
                    & $engine -Action Verify @a | Out-Null
                } elseif (!$wasApplied) { & $engine -Action $preflight @a | Out-Null }
                if ((Get-SafeHash $daemonFile) -cne $before) { throw '无法确认原版。' }
                if (!$panelOnly) {
                    Invoke-BridgeLifecycle start
                    $null=Wait-UpdateHealth $old
                } elseif (!(Get-BridgeProof).healthy) { throw '无法确认原实例状态。' }
                $restored=$true
            }
        } catch { $restored=$false }
        $catalog=Read-Catalog
        $catalog.automatic=$false
        if ($restored) { $catalog.transition=$null; $catalog.message='升级未完成，已确认原版本仍在运行。' }
        else { $catalog.message='自动恢复尚未确认。保留备份和现场，禁止重复更新。' }
        Save-Catalog
        throw $failure
    }
}

function Start-Waiter {
    $proc=[Diagnostics.ProcessStartInfo]::new((Join-Path $PSHOME 'pwsh.exe'))
    $proc.UseShellExecute=$false
    $proc.CreateNoWindow=$true
    $proc.WindowStyle='Hidden'
    foreach ($v in @('-NoProfile','-NonInteractive','-File',$entry,'-Action','Watch')) { $proc.ArgumentList.Add($v) }
    [Diagnostics.Process]::Start($proc).Dispose()
}
function Invoke-UpdateAction {
    $catalog=Read-Catalog
    if ($Action -eq 'Status') { Get-StatusView | ConvertTo-Json -Compress -Depth 4; return }
    if ($catalog.transition) { throw '上次切换未结束，请先检查安装和备份回执。' }
    $offer=Get-Candidate
    $current=$catalog.history[-1]
    switch ($Action) {
        'Publish' { Add-ApprovedPackage; $offer=Get-Candidate }
        'Check' { Assert-Selected $offer; $a=Get-ArgsForPackage $offer; & $engine -Action Check @a; Get-StatusView | ConvertTo-Json -Compress; return }
        'Verify' {
            Assert-Selected $current
            $a=Get-ArgsForPackage $current
            & $engine -Action Verify @a | Out-Null
            $proof=Get-BridgeProof
            if (!$proof.healthy -or !(Test-ManagedPair $current) -or (Get-SafeHash $daemonFile) -cne $current.daemon -or (Get-SafeHash $panelExe) -cne $current.panel) { throw '运行状态与已安装版本不一致。' }
            $proof | ConvertTo-Json -Compress
            return
        }
        'Apply' { Invoke-Switch $false | ConvertTo-Json -Depth 6; return }
        'Rollback' { Invoke-Switch $true | ConvertTo-Json -Depth 6; return }
        'Idle' { Assert-Selected $offer; $catalog.pending=$offer.hash; $catalog.message='已排队，将在空闲时安装。' }
        'Cancel' { $catalog.pending=''; $catalog.automatic=$false; $catalog.message='已取消排队并暂停自动更新。' }
        'AutoOn' { $catalog.automatic=$true; $catalog.message='已开启：本机发布已批准的新版本后，空闲时更新。' }
        'AutoOff' { $catalog.automatic=$false; $catalog.pending=''; $catalog.message='已关闭自动更新并取消排队。' }
        {$_ -in @('Preview','Stable')} {
            $catalog.channel=$Action.ToLowerInvariant()
            $catalog.pending=''
            $catalog.message='通道已切换。不会自动降级。'
            $offer=Get-Candidate
        }
        'Watch' {
            if (!$catalog.pending -or !$offer -or $catalog.pending -cne $offer.hash) { return $false }
            if (Get-UpdateBusyReason ($offer.components -contains '控制面板')) { return $true }
            try {
                if (!(Get-BridgeProof).healthy) { return $true }
                $null=Invoke-Switch $false
            } catch {
                $catalog=Read-Catalog
                if ($catalog.pending -and !$catalog.transition) {
                    $catalog.pending=''
                    $catalog.automatic=$false
                    $catalog.message='校验或安装失败，已停止自动更新。请检查版本与备份。'
                    Save-Catalog
                }
                throw
            }
            return $false
        }
        'Kick' { if (!$catalog.pending -and (!$catalog.automatic -or !$offer)) { return } }
    }
    if ($catalog.automatic -and $offer) { $catalog.pending=$offer.hash }
    Save-Catalog
    if ($catalog.pending) { Start-Waiter }
}
if ($Action -eq 'Status') { Invoke-UpdateAction; return }
$mutex=[Threading.Mutex]::new($false,'Local\CodexImSuiteExecutionRecovery')
$watch=$null
$owned=$false
try {
    if ($Action -eq 'Watch') {
        $watch=[Threading.Mutex]::new($false,'Local\CodexImSuiteUpdateWatcher')
        try { $owned=$watch.WaitOne(0) } catch [Threading.AbandonedMutexException] { $owned=$true }
        if (!$owned) { return }
    }
    do {
        $again=$false
        $locked=$false
        try {
            try { $locked=$mutex.WaitOne(2000) } catch [Threading.AbandonedMutexException] { $locked=$true }
            if (!$locked) {
                if (!$watch) { throw '另一个更新正在进行。' }
                $again=$true
            } elseif ($watch) { $again=Invoke-UpdateAction }
            else { Invoke-UpdateAction }
        } finally { if ($locked) { $mutex.ReleaseMutex() } }
        if ($again) { Start-Sleep -Seconds 25 }
    } while ($again)
} finally {
    if ($owned) { $watch.ReleaseMutex() }
    if ($watch) { $watch.Dispose() }
    $mutex.Dispose()
}
