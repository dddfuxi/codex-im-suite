# Fixed installed Windows target only. All state is read-only; the existing daemon owns stop/start.
function Read-UpdateState([string]$relative, [int]$limit = 1048576) {
    return ConvertFrom-Json -InputObject (Read-SafeText (Join-Path $stateRoot $relative) $limit) -AsHashtable -Depth 64
}
function Get-FleetBusyReason {
    # Do not trust a profile index, a disabled account or the foreground bot.
    # Stopped daemons can leave status/audit records; only a dead, verifiable PID
    # may be ignored. Missing files are normal for a newly configured bot.
    $busy = '其他机器人仍在运行或切换中，请先在机器人页分别停止。'
    $unknown = '其他机器人的运行状态无法核实，已暂停更新。'
    $folder = Join-Path $stateRoot 'bot-instances'
    try {
        if (!(Assert-SafePath $folder $false $true)) { return '' }
        $count = 0
        foreach ($bot in [IO.DirectoryInfo]::new($folder).EnumerateFileSystemInfos()) {
            if (++$count -gt 64 -or $bot -isnot [IO.DirectoryInfo] -or
                $bot.Name -cnotmatch '\A[0-9a-f]{32}\z') { return $unknown }
            Assert-SafePath $bot.FullName $false | Out-Null
            $hash = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($utf8.GetBytes($bot.FullName.ToUpperInvariant()))).ToLowerInvariant()
            foreach ($kind in @('command','supervisor','spawn')) {
                $gate = $null
                if ([Threading.Mutex]::TryOpenExisting("Global\CodexImSuite.Bridge.$kind.$hash", [ref]$gate)) {
                    $gate.Dispose()
                    return $busy
                }
            }
            $dir = Join-Path $bot.FullName 'runtime'
            if (!(Assert-SafePath $dir $false $true)) { continue }
            foreach ($file in @('bridge.pid','bridge-supervisor.pid')) {
                $value = Read-SafeText (Join-Path $dir $file) 128 $true
                if ($null -eq $value) { continue }
                if ($value.Trim() -cnotmatch '\A[1-9][0-9]{0,9}\z') { return $unknown }
                if (Test-LivePid $value) { return $busy }
            }
            foreach ($file in @('status.json','bridge-runtime-audit.json','scheduled-task-control/ready.json')) {
                $body = Read-SafeText (Join-Path $dir $file) 1048576 $true
                if ($null -eq $body) { continue }
                $json = [Text.Json.JsonDocument]::Parse($body, [Text.Json.JsonDocumentOptions]::new())
                try {
                    $ids = @($json.RootElement.EnumerateObject() | Where-Object Name -IEQ 'pid')
                    if ($ids.Count -ne 1 -or $ids[0].Name -cne 'pid') { return $unknown }
                    if (Test-LivePid ($ids[0].Value.GetInt32())) { return $busy }
                } finally { $json.Dispose() }
            }
        }
        return ''
    } catch { return $unknown }
}
function Get-UpdateBusyReason([bool]$includesPanel) {
    $other = Get-FleetBusyReason
    if ($other) { return $other }
    if ($includesPanel) {
        foreach ($proc in Get-Process -Name CodexImSuiteControlPanel -ErrorAction SilentlyContinue) {
            if (!$proc.Path -or $proc.Path -ieq $panelExe) { return '请先关闭主面板，保留更新中心。' }
        }
    }
    $ledger = Read-UpdateState 'runtime/workflow-runs.json' 16777216
    if ($ledger.protocol -cne 'workflow-runtime/v1' -or $ledger.runs -isnot [array]) { throw '任务账本无法验证。' }
    foreach ($row in $ledger.runs) {
        if ($row.status -cin @('running','retrying','retry_pending')) { return '有任务正在执行或等待重试。' }
        if ($row.status -cnotin @('succeeded','failed','cancelled')) { throw '存在未知任务状态。' }
    }
    $audit = Read-UpdateState 'runtime/bridge-runtime-audit.json'
    if ($audit.lastActiveRequest -and $audit.lastActiveRequest.stage -cne 'message_failed') { return '正在处理消息。' }
    foreach ($pendingDir in @('active-reply-control/requests','workflow-control/requests','scheduled-task-control')) {
        $dir = Join-Path $stateRoot "runtime/$pendingDir"
        $pattern=if ($pendingDir -eq 'scheduled-task-control') { '\.request\.json$' } else { '\.(json|processing)$' }
        if ((Assert-SafePath $dir $false $true) -and (Get-ChildItem -LiteralPath $dir -File | Where-Object Name -Match $pattern | Select-Object -First 1)) { return '有待处理的控制请求。' }
    }
    $taskRoot = Join-Path $stateRoot 'data/scheduled-tasks'
    foreach ($part in @('tasks','states')) { Assert-SafePath (Join-Path $taskRoot $part) $false | Out-Null }
    $tasks = @(Get-ChildItem -LiteralPath (Join-Path $taskRoot 'tasks') -File -Filter '*.json')
    $states = @(Get-ChildItem -LiteralPath (Join-Path $taskRoot 'states') -File -Filter '*.json')
    if ($tasks.Count -ne $states.Count) { throw '计划任务和状态不匹配。' }
    foreach ($entry in $states) {
        $task = Read-UpdateState ('data/scheduled-tasks/tasks/' + $entry.Name)
        $ss = Read-UpdateState ('data/scheduled-tasks/states/' + $entry.Name)
        if ($ss.taskId -cne $entry.BaseName -or $ss.version -lt 1 -or $task.enabled -isnot [bool]) { throw '计划任务状态不可核验。' }
        if ($ss.runningRunId -or $ss.queuedRunId -or $ss.runningLeaseUntil) { return '计划任务正在运行或排队。' }
        if ($task.enabled -and $ss.nextRunAt -and [DateTimeOffset]$ss.nextRunAt -le [DateTimeOffset]::UtcNow.AddMinutes(2)) { return '计划任务即将开始。' }
    }
    return ''
}
function Get-BridgeProof {
    $status = Read-UpdateState 'runtime/status.json'
    $audit = Read-UpdateState 'runtime/bridge-runtime-audit.json'
    $ready = Read-UpdateState 'runtime/scheduled-task-control/ready.json'
    $bp = [int](Read-SafeText (Join-Path $stateRoot 'runtime/bridge.pid') 128)
    $sp = [int](Read-SafeText (Join-Path $stateRoot 'runtime/bridge-supervisor.pid') 128)
    if ($bp -le 0 -or $sp -le 0 -or !$status.running -or $status.pid -ne $bp -or $audit.pid -ne $bp -or !$status.runId -or $status.runId -cne $audit.runId) { throw 'Bridge 进程与运行记录不一致。' }
    $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$bp"
    $sup = Get-CimInstance Win32_Process -Filter "ProcessId=$sp"
    $line = [string]$sup.CommandLine
    if ($line -match '(?i)-EncodedCommand\s+"?([a-z0-9+/=]+)') { $line = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($Matches[1])) }
    if ($proc.Name -ine 'node.exe' -or !$proc.CommandLine.Replace('/','\').Contains($daemonFile,[StringComparison]::OrdinalIgnoreCase) -or
        $sup.Name -notin @('powershell.exe','pwsh.exe') -or !$line.Replace('/','\').Contains($protectedPaths['installed-windows-supervisor'],[StringComparison]::OrdinalIgnoreCase)) { throw '不能确认正在运行的程序来自本安装目录。' }
    $age = ([DateTimeOffset]::UtcNow - [DateTimeOffset]$audit.lastHeartbeatAt).TotalSeconds
    $loaded = $proc.CreationDate.ToUniversalTime() -ge (Get-Item -LiteralPath $daemonFile).LastWriteTimeUtc
    $connected = $status.channels -contains 'feishu' -and $audit.feishuWs.state -eq 'connected' -and [DateTimeOffset]$audit.feishuWs.updatedAt -ge [DateTimeOffset]$audit.startedAt
    $readyAge=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()-[long]$ready.at
    $scheduler = $ready.protocol -ceq 'cti-scheduled-task-control/v1' -and $ready.pid -eq $bp -and
        $ready.generation -match '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' -and $readyAge -ge -1000 -and $readyAge -le 5000
    return [ordered]@{pid=$bp; supervisor=$sp; startedAt=$audit.startedAt; heartbeat=$audit.lastHeartbeatAt; ws=$audit.feishuWs.state
        scheduledReady=$scheduler; loaded=$loaded; healthy=($age -ge -5 -and $age -lt 55 -and $connected -and $loaded -and $scheduler -and !$audit.lastUnhandledError)}
}
function Invoke-BridgeLifecycle([string]$operation) {
    if ($operation -cnotin @('stop','start')) { throw '无效操作。' }
    $entry = Join-Path $runtimeRoot 'scripts/daemon.ps1'
    Assert-SafePath $entry $true | Out-Null
    if ($operation -eq 'stop') {
        $other = Get-FleetBusyReason
        if ($other) { throw $other }
        $drain = & (Join-Path $runtimeRoot 'scripts/workflow-drain.ps1') -TimeoutMs 0
        if (!$drain.Ok -or $drain.Forced -or $drain.ActiveCount -ne 0) { throw '未通过空闲检查，不能停止服务。' }
    } else { Assert-FreshInstalledDaemon }
    $info=[Diagnostics.ProcessStartInfo]::new((Join-Path $PSHOME 'pwsh.exe'))
    $info.UseShellExecute=$false
    $info.CreateNoWindow=$true
    $info.WindowStyle='Hidden'
    $info.WorkingDirectory=$runtimeRoot
    foreach ($v in @('-NoLogo','-NoProfile','-NonInteractive','-File',$entry,'-Command',$operation,'-Source','cli','-DrainTimeoutMs','0')) { $info.ArgumentList.Add($v) }
    $child=[Diagnostics.Process]::Start($info)
    try {
        if (!$child.WaitForExit(90000)) { throw "Bridge $operation 等待超时，需核对现场。" }
        if ($child.ExitCode -ne 0) { throw "Bridge $operation 未成功。" }
    } finally { $child.Dispose() }
}
function Wait-UpdateHealth([object]$old) {
    $end = [DateTimeOffset]::UtcNow.AddSeconds(60)
    do {
        try {
            $current = Get-BridgeProof
            if ($current.healthy -and $old.pid -ne $current.pid -and $old.supervisor -ne $current.supervisor -and
                [DateTimeOffset]$current.heartbeat -gt ([DateTimeOffset]$current.startedAt).AddSeconds(2)) { return $current }
        } catch { }
        Start-Sleep -Milliseconds 1200
    } while ([DateTimeOffset]::UtcNow -lt $end)
    throw '新实例心跳、飞书连接或计划服务未通过验收。'
}
function Get-UpdateProtection([bool]$FleetSwitch = $false) {
    $result = [ordered]@{}
    foreach ($relative in @('config.env','data/permissions.json','data/feishu-group-permissions.json','data/bindings.json','data/sessions.json','runtime/workflow-runs.json','feishu-desktop-dispatch.json','feishu-desktop-dispatch/state.json','runtime/feishu-authorization-continuations.json')) {
        $result[$relative] = Get-SafeHash (Join-Path $stateRoot $relative) $true
    }
    foreach ($relative in @('.suite-release.json','scripts/daemon.ps1','scripts/workflow-drain.ps1','scripts/supervisor-windows.ps1','dist/scheduled-task-cli.mjs')) {
        if ($FleetSwitch -and $relative -ceq 'scripts/supervisor-windows.ps1') { continue }
        $result[$relative] = Get-SafeHash (Join-Path $runtimeRoot $relative)
    }
    foreach ($entry in Get-ChildItem -LiteralPath (Join-Path $stateRoot 'data/scheduled-tasks/tasks') -Filter '*.json' -File) {
        $result['plan-' + $entry.BaseName] = Get-SafeHash $entry.FullName
    }
    $bytes = $utf8.GetBytes(($result | ConvertTo-Json -Compress))
    return [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes)).ToLowerInvariant()
}
