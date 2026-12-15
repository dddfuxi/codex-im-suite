#requires -Version 7.2
[CmdletBinding()]
param([switch]$SelfTest)

$ErrorActionPreference = 'Stop'
$utf8 = [Text.UTF8Encoding]::new($false, $true)
$OutputEncoding = $utf8
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[void][Windows.Forms.Application]::SetHighDpiMode([Windows.Forms.HighDpiMode]::SystemAware)
[Windows.Forms.Application]::EnableVisualStyles()

$backend = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot 'suite-update.ps1'))
$pwshPath = Join-Path $PSHOME 'pwsh.exe'
$state = @{ running = $null; snapshot = $null; next = [datetime]::MaxValue }
$verbs = [ordered]@{
    Status = '检查更新'; Apply = '立即更新'; Idle = '空闲时更新'; Cancel = '取消排队'; Rollback = '回退版本'
    Stable = '稳定版'; Preview = '预览版'; AutoOn = '开启自动更新'; AutoOff = '关闭自动更新'
}
$form = [Windows.Forms.Form]::new()
$form.Text = 'Codex IM Suite · 更新中心'
$form.StartPosition = 'CenterScreen'
$form.AutoScaleMode = 'None'
$form.AutoScroll = $true
$form.BackColor = [Drawing.ColorTranslator]::FromHtml('#F2F5F9')
$area = [Windows.Forms.Screen]::PrimaryScreen.WorkingArea
$scale = [Math]::Max(1.0, [Math]::Min($form.DeviceDpi / 96.0, [Math]::Min(($area.Width - 40) / 860.0, ($area.Height - 60) / 638.0)))
function Px([int]$value) { return [int][Math]::Round($value * $scale) }
$form.ClientSize = [Drawing.Size]::new((Px 860), (Px 638))
$form.MinimumSize = [Drawing.Size]::new([Math]::Min($area.Width, $form.Width), [Math]::Min($area.Height, $form.Height))
$ink = [Drawing.ColorTranslator]::FromHtml('#172B44')
$muted = [Drawing.ColorTranslator]::FromHtml('#4F637A')
$blue = [Drawing.ColorTranslator]::FromHtml('#135ABE')
$warning = [Drawing.ColorTranslator]::FromHtml('#9D410C')
$line = [Drawing.ColorTranslator]::FromHtml('#CFD9E5')
$fonts = @{}
function Get-UiFont([int]$pixels, [bool]$bold = $false) {
    $key = "$pixels-$bold"
    if (!$fonts[$key]) {
        $style = if ($bold) { [Drawing.FontStyle]::Bold } else { [Drawing.FontStyle]::Regular }
        $fonts[$key] = [Drawing.Font]::new('Microsoft YaHei UI', [single]($pixels * $scale), $style, [Drawing.GraphicsUnit]::Pixel)
    }
    return $fonts[$key]
}
$form.Font = Get-UiFont 14
$tip = [Windows.Forms.ToolTip]::new()
$tip.AutoPopDelay = 15000
function Place($parent, $control, $x, $y, $w, $h, $anchor = 'Top, Left') {
    $control.SetBounds((Px $x), (Px $y), (Px $w), (Px $h))
    $control.Anchor = $anchor
    $parent.Controls.Add($control)
    return $control
}
function Label($parent, $text, $x, $y, $w, $h, $size = 14, $bold = $false, $color = $ink, $anchor = 'Top, Left') {
    $c = [Windows.Forms.Label]::new()
    $c.Text = $text
    $c.UseMnemonic = $false
    $c.AutoEllipsis = $true
    $c.TextAlign = 'MiddleLeft'
    $c.Font = Get-UiFont $size $bold
    $c.ForeColor = $color
    return Place $parent $c $x $y $w $h $anchor
}
function Button($name, $x, $y, $w, $anchor = 'Bottom, Left') {
    $c = [Windows.Forms.Button]::new()
    $c.Text = $verbs[$name]
    $c.Tag = $name
    $c.FlatStyle = 'Flat'
    $c.BackColor = [Drawing.Color]::White
    $c.ForeColor = $ink
    $c.FlatAppearance.BorderColor = $line
    $c.Cursor = 'Hand'
    $c.Enabled = $false
    $c.Add_Click({ param($sender, $eventArgs) Start-UpdateOperation $sender.Tag })
    return Place $form $c $x $y $w 36 $anchor
}
function Set-Label($control, [string]$value) {
    $control.Text = $value
    $tip.SetToolTip($control, $value)
}

$stretch = 'Top, Left, Right'
$bottom = 'Bottom, Left, Right'
[void](Label $form '更新中心' 24 10 190 46 25 $true)
$lastCheck = Label $form '等待检查' 245 16 462 34 13 $false $muted 'Top, Right'
$lastCheck.TextAlign = 'MiddleRight'
$check = Button Status 726 15 110 'Top, Right'
$installed = Place $form ([Windows.Forms.Panel]::new()) 24 68 812 134 $stretch
$installed.BackColor = [Drawing.Color]::White
[void](Label $installed '当前版本' 16 9 160 24 13 $false $muted)
$current = Label $installed '读取中…' 16 32 341 38 22 $true
$health = Label $installed '正在检查本机服务' 366 12 427 30 15 $true $blue $stretch
$installedAt = Label $installed '' 366 44 427 24 13 $false $muted $stretch
$versions = Label $installed '' 16 74 775 24 14 $false $ink $stretch
$fingerprints = Label $installed '' 16 100 775 24 13 $false $muted $stretch

$release = Place $form ([Windows.Forms.Panel]::new()) 24 214 812 224 'Top, Bottom, Left, Right'
$release.BackColor = [Drawing.Color]::White
$candidate = Label $release '正在读取受信更新包…' 16 8 484 36 18 $true $ink $stretch
$pending = Label $release '' 506 12 287 28 13 $true $blue 'Top, Right'
$pending.TextAlign = 'MiddleRight'
$components = Label $release '' 16 44 776 25 14 $false $muted $stretch
[void](Label $release '更新说明' 16 75 180 23 13 $true $ink)
$notes = [Windows.Forms.TextBox]::new()
$notes.Multiline = $true
$notes.ReadOnly = $true
$notes.ScrollBars = 'Vertical'
$notes.BorderStyle = 'None'
$notes.BackColor = [Drawing.Color]::White
$notes.ForeColor = $ink
$notes.AccessibleName = '更新说明'
[void](Place $release $notes 18 102 774 81 'Top, Bottom, Left, Right')
$panelHint = Label $release '更新包包含主面板时，请先关闭主面板，保留此窗口。' 16 187 776 27 13 $false $warning $bottom

[void](Label $form '更新通道' 24 451 82 36 14 $true $ink 'Bottom, Left')
$stable = Button Stable 112 451 84
$preview = Button Preview 201 451 84
$autoState = Label $form '' 312 451 186 36 14 $false $muted 'Bottom, Left'
$auto = Button AutoOn 500 451 139
$rollback = Button Rollback 648 451 188 'Bottom, Right'
$message = Label $form '正在获取本机状态…' 24 497 812 29 14 $true $ink $bottom
$feedback = Label $form '' 24 526 812 28 13 $false $muted $bottom
$apply = Button Apply 24 570 138
$apply.BackColor = $blue
$apply.ForeColor = [Drawing.Color]::White
$apply.FlatAppearance.BorderSize = 0
$apply.Font = Get-UiFont 14 $true
$idle = Button Idle 173 570 139
$cancel = Button Cancel 323 570 110
$activity = Label $form '' 451 569 385 38 13 $false $muted 'Bottom, Right'
$activity.TextAlign = 'MiddleRight'
$buttons = @($check,$apply,$idle,$cancel,$stable,$preview,$auto,$rollback)
$timer = [Windows.Forms.Timer]::new()
$timer.Interval = 200

function Format-Field($value, $fallback = '未知') {
    if ($null -eq $value -or [string]::IsNullOrWhiteSpace([string]$value)) { return $fallback }
    return ([string]$value).Trim()
}
function Format-Hash($value) {
    if ($value -match '^[a-fA-F0-9]{12,64}$') { return $value.Substring(0,12) }
    return '未知'
}
function Test-ManifestHash($value) {
    return $value -is [string] -and $value -cmatch '\A[a-f0-9]{64}\z'
}
function Set-ButtonAvailability {
    foreach ($b in $buttons) { $b.Enabled = $false }
    if ($state.running) { return }
    $check.Enabled = $true
    $s = $state.snapshot
    if (!$s -or $s.transition) { return }
    $queued = ![string]::IsNullOrWhiteSpace($s.pending)
    $hasUpdate = ![string]::IsNullOrWhiteSpace($s.available) -and (Test-ManifestHash $s.availableHash)
    $apply.Enabled = $hasUpdate -and !$s.busy -and !$queued
    $idle.Enabled = $hasUpdate -and !$queued
    $cancel.Enabled = $queued
    $rollback.Enabled = $s.canRollback -and (Test-ManifestHash $s.currentHash) -and !$s.busy -and !$queued
    $stable.Enabled = !$queued -and $s.channel -ne 'stable'
    $preview.Enabled = !$queued -and $s.channel -ne 'preview'
    $auto.Enabled = $true
}
function Show-UpdateStatus([string]$json) {
    $s = $json | ConvertFrom-Json -AsHashtable -Depth 8
    if ($s -isnot [Collections.IDictionary] -or $s.channel -notin @('stable','preview') -or
        $s.automatic -isnot [bool] -or $s.busy -isnot [bool] -or $s.transition -isnot [bool] -or
        $s.canRollback -isnot [bool] -or $s.components -isnot [array]) {
        throw 'invalid_status'
    }
    if (($s.available -and !(Test-ManifestHash $s.availableHash)) -or ($s.canRollback -and !(Test-ManifestHash $s.currentHash))) {
        throw 'invalid_manifest_identity'
    }
    foreach ($name in @('current','available','notes','installedAt','rollbackVersion','pending','health','daemonHash','panelHash','sdk','cli','message')) {
        if (!$s.Contains($name) -or ($null -ne $s[$name] -and $s[$name] -isnot [string] -and $s[$name] -isnot [datetime])) { throw 'invalid_field' }
    }
    foreach ($item in $s.components) { if ($item -isnot [string]) { throw 'invalid_component' } }
    Set-Label $current (Format-Field $s.current)
    Set-Label $health ('服务状态：' + (Format-Field $s.health))
    $when = if ($s.installedAt -is [datetime]) { $s.installedAt.ToLocalTime().ToString('yyyy-MM-dd HH:mm:ss') } else { Format-Field $s.installedAt '暂无记录' }
    Set-Label $installedAt ('安装时间：' + $when)
    Set-Label $versions ('Codex SDK  ' + (Format-Field $s.sdk) + '        Codex CLI  ' + (Format-Field $s.cli))
    $fingerprints.Text = 'Bridge  ' + (Format-Hash $s.daemonHash) + '        主面板  ' + (Format-Hash $s.panelHash) + '        SHA-256 前 12 位'
    $tip.SetToolTip($fingerprints, ('Bridge: ' + $s.daemonHash + [Environment]::NewLine + '主面板: ' + $s.panelHash))
    Set-Label $candidate $(if ($s.available) { '受信更新包  ' + $s.available } else { '暂无可用的受信更新包' })
    Set-Label $pending $(if ($s.pending) { '已排队：' + $s.pending } else { '' })
    $componentLabel = if ($s.available) { '更新组件：' } else { '当前版本组件：' }
    Set-Label $components $(if ($s.components.Count) { $componentLabel + ($s.components -join '、') } else { '没有待更新组件' })
    $noteText = (Format-Field $s.notes '暂无更新说明。') -replace '\r?\n', [Environment]::NewLine
    if ($notes.Text -cne $noteText) { $notes.Text = $noteText }
    $panelHint.Text = if ($s.components -match '面板|panel') { '此版本包含主面板。更新或回退前，请自行关闭主面板，保留更新中心。' }
        else { '版本包含主面板时，更新或回退前请自行关闭主面板，保留更新中心。' }
    foreach ($b in @($stable,$preview)) {
        $chosen = $b.Tag -eq $s.channel
        $b.Text = $(if ($chosen) { '✓ ' } else { '' }) + $verbs[$b.Tag]
        $b.BackColor = if ($chosen) { [Drawing.Color]::AliceBlue } else { [Drawing.Color]::White }
    }
    $autoState.Text = if ($s.automatic) { '自动更新：已开启' } else { '自动更新：已关闭' }
    $auto.Tag = if ($s.automatic) { 'AutoOff' } else { 'AutoOn' }
    $auto.Text = $verbs[$auto.Tag]
    $rollback.Text = if ($s.canRollback -and $s.rollbackVersion) { '回退至 ' + $s.rollbackVersion } else { '回退版本' }
    $tip.SetToolTip($rollback, $rollback.Text)
    $message.ForeColor = if ($s.busy) { $warning } else { $ink }
    Set-Label $message (Format-Field $s.message $(if ($s.busy) { '当前有任务正在运行，可选择空闲时更新。' } else { '已读取本机更新状态。' }))
    $lastCheck.Text = '上次检查  ' + [datetime]::Now.ToString('yyyy-MM-dd HH:mm:ss')
    $activity.Text = if ($s.transition) { '版本切换尚未确认，仅可检查状态' } elseif ($s.busy) { '当前忙碌，稍后将自动刷新' }
        elseif ($s.pending) { '已安排更新，等待空闲' } else { '' }
    $state.snapshot = $s
    $state.next = [datetime]::Now.AddSeconds($(if ($s.transition -or $s.busy -or $s.pending) { 12 } else { 60 }))
    Set-ButtonAvailability
}

function New-UpdateStartInfo([string]$verb) {
    if (!$verbs.Contains($verb)) { throw 'invalid_action' }
    $info = [Diagnostics.ProcessStartInfo]::new()
    $info.FileName = $pwshPath
    $info.WorkingDirectory = $PSScriptRoot
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.WindowStyle = 'Hidden'
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    foreach ($arg in @('-NoLogo','-NoProfile','-NonInteractive','-WindowStyle','Hidden','-File',$backend,'-Action',$verb)) {
        $info.ArgumentList.Add($arg)
    }
    if ($verb -in @('Apply','Idle','Rollback')) {
        $hash = if ($verb -eq 'Rollback') { $state.snapshot.currentHash } else { $state.snapshot.availableHash }
        if ($state.snapshot.transition -or !(Test-ManifestHash $hash)) { throw 'no_pinned_version' }
        $info.ArgumentList.Add('-ExpectedManifestHash')
        $info.ArgumentList.Add($hash)
    }
    return $info
}

function Show-OperationFailure([string]$verb) {
    $state.snapshot = $null
    $state.next = [datetime]::Now.AddSeconds(15)
    $activity.Text = ''
    $message.ForeColor = $warning
    if ($verb -eq 'Status') {
        Set-Label $message '无法核验最新状态。请检查更新组件是否完整，然后重新检查。'
        $lastCheck.Text = '状态未确认 · ' + [datetime]::Now.ToString('HH:mm:ss')
    } else {
        Set-Label $feedback ($verbs[$verb] + '未确认成功。请核对服务状态、排队情况和主面板是否已关闭。')
        $feedback.ForeColor = $warning
    }
    Set-ButtonAvailability
}

function Start-UpdateOperation([string]$verb) {
    if ($SelfTest -or $state.running -or !$verbs.Contains($verb)) { return }
    if ($verb -ne 'Status' -and !($buttons | Where-Object { $_.Tag -eq $verb -and $_.Enabled })) { return }
    $proc = $null
    $capture = $null
    try {
        $file = Get-Item -LiteralPath $backend -ErrorAction Stop
        if ($file.PSIsContainer -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'invalid_backend' }
        $proc = [Diagnostics.Process]::new()
        $proc.StartInfo = New-UpdateStartInfo $verb
        $capture = if ($verb -eq 'Status') {
            # A non-expandable stream bounds the whole status document. Other output is discarded.
            $sink = [IO.MemoryStream]::new([byte[]]::new(131072), $true)
            $sink.SetLength(0)
            $sink
        } else { [IO.Stream]::Null }
        if (!$proc.Start()) { throw 'start_failed' }
        $state.running = @{
            verb = $verb; process = $proc; watch = [Diagnostics.Stopwatch]::StartNew(); capture = $capture
            output = $proc.StandardOutput.BaseStream.CopyToAsync($capture)
            errors = $proc.StandardError.BaseStream.CopyToAsync([IO.Stream]::Null)
        }
        $activity.Text = '正在' + $verbs[$verb] + '…'
        if ($verb -ne 'Status') {
            $feedback.ForeColor = $muted
            Set-Label $feedback '正在等待本机操作回执，请保留此窗口。'
        }
        Set-ButtonAvailability
    } catch {
        if ($proc) { $proc.Dispose() }
        if ($capture) { $capture.Dispose() }
        $state.running = $null
        Show-OperationFailure $verb
    }
}

function Update-WindowTick {
    $op = $state.running
    if (!$op) {
        if ([datetime]::Now -ge $state.next) { Start-UpdateOperation Status }
        return
    }
    $seconds = [int]$op.watch.Elapsed.TotalSeconds
    $verb = $op.verb
    $done = $false
    try {
        # Only an isolated, read-only status probe can be ended by the window.
        if ($verb -eq 'Status' -and ($seconds -ge 25 -or $op.output.IsFaulted -or $op.errors.IsFaulted)) {
            if (!$op.process.HasExited) { $op.process.Kill() }
            throw 'status_unavailable'
        }
        if (!$op.process.HasExited -or ($verb -eq 'Status' -and (!$op.output.IsCompleted -or !$op.errors.IsCompleted))) {
            if ($seconds -ge 2) { $activity.Text = '正在' + $verbs[$verb] + ' · ' + $seconds + ' 秒' }
            return
        }
        $done = $true
        if ($op.process.ExitCode -ne 0 -or ($verb -eq 'Status' -and (!$op.output.IsCompletedSuccessfully -or !$op.errors.IsCompletedSuccessfully))) { throw 'not_confirmed' }
        if ($verb -eq 'Status') {
            $json = $utf8.GetString($op.capture.ToArray()).Trim()
            if (!$json.StartsWith('{') -or $json -match '[\r\n]') { throw 'invalid_response' }
            Show-UpdateStatus $json
        } else {
            $feedback.ForeColor = $blue
            Set-Label $feedback ($verbs[$verb] + '命令已返回，以下次检查的状态为准。')
        }
    } catch {
        $done = $true
        Show-OperationFailure $verb
    } finally {
        if ($done) {
            $op.process.Dispose()
            $op.capture.Dispose()
            $state.running = $null
            if ($verb -ne 'Status') { Start-UpdateOperation Status }
            Set-ButtonAvailability
        }
    }
}

function Test-UpdateWindow {
    $sim = [ordered]@{
        current = '2.0.0'; channel = 'stable'; automatic = $false; available = '2.0.1'
        currentHash = 'c' * 64; availableHash = 'd' * 64; transition = $false
        notes = '验证更新说明与中文标点。'; components = @('Bridge','主面板'); installedAt = '2026-12-14T15:00:00Z'
        canRollback = $true; rollbackVersion = '1.9.9'; pending = ''; busy = $false; health = '飞书连接正常'
        daemonHash = 'a' * 64; panelHash = 'b' * 64; sdk = '0.55.0'; cli = '0.60.1'; message = '可以更新。'
    }
    Show-UpdateStatus ($sim | ConvertTo-Json -Compress)
    if ($form.Visible -or !$apply.Enabled -or !$idle.Enabled -or !$rollback.Enabled -or $cancel.Enabled -or
        $stable.Enabled -or !$preview.Enabled -or $auto.Tag -ne 'AutoOn' -or $current.Text -ne $sim.current -or
        $candidate.Text -notmatch '2\.0\.1' -or $notes.Text -cne $sim.notes -or $panelHint.Text -notmatch '自行关闭主面板' -or
        $versions.Text -notmatch '0\.55\.0.*0\.60\.1' -or $health.Text -notmatch '飞书连接正常') { throw 'ready_view_failed' }
    foreach ($verb in $verbs.Keys) {
        $info = New-UpdateStartInfo $verb
        $argsList = $info.ArgumentList
        $i = $argsList.IndexOf('-File')
        if (!$info.CreateNoWindow -or $info.UseShellExecute -or $info.WindowStyle -ne 'Hidden' -or $i -lt 0 -or
            $argsList[$i+1] -cne $backend -or $argsList[$i+2] -cne '-Action' -or $argsList[$i+3] -cne $verb) { throw 'launch_contract_failed' }
        if ($verb -in @('Apply','Idle','Rollback')) {
            $expected = if ($verb -eq 'Rollback') { $sim.currentHash } else { $sim.availableHash }
            if ($argsList[-2] -cne '-ExpectedManifestHash' -or $argsList[-1] -cne $expected) { throw 'version_pin_failed' }
        } elseif ($argsList.Count -ne $i+4) { throw 'unexpected_argument' }
    }
    foreach ($bad in @('', ('A' * 64), ('a' * 63), (('a' * 64) + [Environment]::NewLine))) {
        $state.snapshot.availableHash = $bad
        $state.snapshot.currentHash = $bad
        foreach ($verb in @('Apply','Idle','Rollback')) {
            $accepted = $false
            try { $null = New-UpdateStartInfo $verb; $accepted = $true } catch {}
            if ($accepted) { throw 'unpinned_operation' }
        }
    }
    $sim.transition = $true
    Show-UpdateStatus ($sim | ConvertTo-Json -Compress)
    if (!$check.Enabled -or ($buttons | Where-Object { $_ -ne $check -and $_.Enabled })) { throw 'transition_view_failed' }
    $sim.transition = $false
    $sim.busy = $true
    $sim.channel = 'preview'
    $sim.automatic = $true
    Show-UpdateStatus ($sim | ConvertTo-Json -Compress)
    if ($apply.Enabled -or !$idle.Enabled -or $rollback.Enabled -or $preview.Enabled -or !$stable.Enabled -or $auto.Tag -ne 'AutoOff') { throw 'busy_view_failed' }
    $sim.pending = '2.0.1'
    Show-UpdateStatus ($sim | ConvertTo-Json -Compress)
    if (!$cancel.Enabled -or $apply.Enabled -or $idle.Enabled -or $stable.Enabled -or $pending.Text -notmatch '2\.0\.1') { throw 'queue_view_failed' }
    $sim.available = $null
    $sim.pending = ''
    $sim.busy = $false
    $sim.canRollback = $false
    $sim.components = @()
    Show-UpdateStatus ($sim | ConvertTo-Json -Compress)
    if ($apply.Enabled -or $idle.Enabled -or $rollback.Enabled -or $cancel.Enabled -or $candidate.Text -notmatch '暂无') { throw 'empty_view_failed' }
    Show-OperationFailure Apply
    if (!$check.Enabled -or $auto.Enabled -or $feedback.Text -notmatch '未确认成功') { throw 'failure_view_failed' }
    if ($state.running -or $form.Visible) { throw 'unexpected_side_effect' }
    [pscustomobject]@{ ok = $true; visible = $false; backendInvoked = $false; views = 6; commands = $verbs.Count; pinned = $true } | ConvertTo-Json -Compress
}

try {
    if ($SelfTest) { Test-UpdateWindow; return }
    $timer.Add_Tick({ Update-WindowTick })
    $form.Add_Shown({ $timer.Start(); Start-UpdateOperation Status })
    $form.Add_FormClosing({
        param($sender, $eventArgs)
        if ($state.running -and $state.running.verb -ne 'Status') {
            $eventArgs.Cancel = $true
            Set-Label $feedback '操作仍在运行。为保留更新和回退回执，请等操作结束后再关闭。'
        }
    })
    [Windows.Forms.Application]::Run($form)
} finally {
    $timer.Stop()
    $timer.Dispose()
    if ($state.running) {
        $op = $state.running
        if ($op.verb -eq 'Status' -and !$op.process.HasExited) { try { $op.process.Kill() } catch {} }
        $op.process.Dispose()
        $op.capture.Dispose()
    }
    $tip.Dispose()
    $form.Dispose()
    foreach ($font in $fonts.Values) { $font.Dispose() }
}
