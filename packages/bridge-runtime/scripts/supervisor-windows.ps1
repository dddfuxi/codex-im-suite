<#
.SYNOPSIS
  Windows daemon manager for claude-to-im bridge.

.DESCRIPTION
  Manages the bridge process on Windows.
  Preferred: WinSW or NSSM wrapping as a Windows Service.
  Fallback:  Start-Process with hidden window + PID tracking.

  Usage:
    powershell -File scripts\daemon.ps1 start
    powershell -File scripts\daemon.ps1 stop
    powershell -File scripts\daemon.ps1 status
    powershell -File scripts\daemon.ps1 logs [N]
    powershell -File scripts\daemon.ps1 install-service   # WinSW/NSSM setup
    powershell -File scripts\daemon.ps1 uninstall-service
#>

param(
    [Parameter(Position=0)]
    [ValidateSet('start','stop','status','logs','install-service','uninstall-service','help','run-supervisor')]
    [string]$Command = 'help',

    [Parameter(Position=1)]
    [int]$LogLines = 50,

    [string]$CommandCompletionPath = '',
    [string]$RootHash = ''
)

$ErrorActionPreference = 'Stop'
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

# Paths
$DefaultCtiHome = Join-Path $HOME '.claude-to-im'
if (-not $env:CTI_HOME) {
    $env:CTI_HOME = $DefaultCtiHome
}
if ($env:CTI_HOME -notmatch '^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/?\.][^\\/]*[\\/][^\\/]+[\\/])' -or
    $env:CTI_HOME -match '[\x00-\x1f*?"<>|]|(?:^|[\\/])\.{1,2}(?:[\\/]|$)') {
    throw 'bridge_state_root_invalid: an absolute CTI_HOME is required.'
}
$CtiHome = [IO.Path]::GetFullPath($env:CTI_HOME).TrimEnd('\', '/')
if ($CtiHome.Length -le 3) { throw 'bridge_state_root_invalid' }
$env:CTI_HOME = $CtiHome
function Get-PathHash([string]$Value) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $digest = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($Value.ToUpperInvariant()))
        return [BitConverter]::ToString($digest).Replace('-', '').ToLowerInvariant()
    } finally { $sha.Dispose() }
}
$StateHash = Get-PathHash $CtiHome
if (($Command -eq 'run-supervisor' -and $RootHash -cne $StateHash) -or
    ($Command -ne 'run-supervisor' -and $RootHash)) { throw 'bridge_runtime_owner_unconfirmed: state root mismatch.' }
$SkillDir   = Split-Path -Parent (Split-Path -Parent $PSCommandPath)
$RuntimeDir = Join-Path $CtiHome 'runtime'
$PidFile    = Join-Path $RuntimeDir 'bridge.pid'
$SupervisorPidFile = Join-Path $RuntimeDir 'bridge-supervisor.pid'
$StopFlagFile = Join-Path $RuntimeDir 'bridge.stop'
$StatusFile = Join-Path $RuntimeDir 'status.json'
$LogFile    = Join-Path (Join-Path $CtiHome 'logs') 'bridge.log'
$ErrorLogFile = Join-Path (Join-Path $CtiHome 'logs') 'bridge-error.log'
$SupervisorLogFile = Join-Path (Join-Path $CtiHome 'logs') 'bridge-supervisor.log'
$SupervisorErrorLogFile = Join-Path (Join-Path $CtiHome 'logs') 'bridge-supervisor-error.log'
$DaemonMjs  = Join-Path (Join-Path $SkillDir 'dist') 'daemon.mjs'
$script:IsolatedCommandCompletionPath = if ([string]::IsNullOrWhiteSpace($CommandCompletionPath)) {
    $env:CTI_DAEMON_COMMAND_COMPLETION_PATH
} else {
    $CommandCompletionPath
}
# 该回执只属于当前 start 命令包装器，禁止让长驻 Supervisor/Bridge 继承。
[System.Environment]::SetEnvironmentVariable('CTI_DAEMON_COMMAND_COMPLETION_PATH', $null)

$ServiceName = 'ClaudeToIMBridge'
$UseGlobalWindowsService = [string]::Equals(
    [IO.Path]::GetFullPath($CtiHome).TrimEnd('\', '/'),
    [IO.Path]::GetFullPath($DefaultCtiHome).TrimEnd('\', '/'),
    [StringComparison]::OrdinalIgnoreCase)

# Helpers

function Enter-BridgeLock {
    param([string]$Kind, [int]$TimeoutMs = 0)
    $mutex = [Threading.Mutex]::new($false, "Global\CodexImSuite.Bridge.$Kind.$StateHash")
    try {
        try { $owned = $mutex.WaitOne($TimeoutMs) }
        catch [Threading.AbandonedMutexException] { $owned = $true }
        if (-not $owned) { throw 'bridge_lifecycle_busy: this state root is already in use.' }
        return $mutex
    } catch { $mutex.Dispose(); throw }
}

function Exit-BridgeLock {
    param([Threading.Mutex]$Lock)
    try { $Lock.ReleaseMutex() } finally { $Lock.Dispose() }
}

function Start-ScopedSupervisor {
    param([hashtable]$Launch)
    # A secondary bot must not inherit credentials, model routes, command hooks
    # or file overrides from the process controlling a different bot. Leave the
    # caller's environment intact when the script is invoked in-process.
    if ($UseGlobalWindowsService) { return Start-Process @Launch }
    $keep = @('CTI_HOME','SystemRoot','SystemDrive','WINDIR','COMSPEC','PATH','PATHEXT','TEMP','TMP','TMPDIR',
        'USERPROFILE','HOME','HOMEDRIVE','HOMEPATH','USERNAME','USERDOMAIN','COMPUTERNAME','APPDATA','LOCALAPPDATA',
        'ProgramFiles','ProgramFiles(x86)','ProgramW6432','CommonProgramFiles','CommonProgramFiles(x86)',
        'CommonProgramW6432','ProgramData','ALLUSERSPROFILE','PROCESSOR_ARCHITECTURE','NUMBER_OF_PROCESSORS','OS',
        'LANG','LC_ALL')
    $removed = @{}
    try {
        foreach ($key in [Environment]::GetEnvironmentVariables().Keys) {
            if ($key -in $keep) { continue }
            $removed[$key] = [Environment]::GetEnvironmentVariable($key)
            [Environment]::SetEnvironmentVariable($key, $null)
        }
        return Start-Process @Launch
    } finally {
        foreach ($key in $removed.Keys) { [Environment]::SetEnvironmentVariable($key, $removed[$key]) }
    }
}

function Test-ServicePathMatch {
    param([string]$Configured, [string]$Expected)
    $value = $Configured.Trim()
    if ($value.Length -ge 2 -and $value.StartsWith('"') -and $value.EndsWith('"')) {
        $value = $value.Substring(1, $value.Length - 2)
    }
    if ($value.Contains('"') -or $value -notmatch '^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)') { return $false }
    try {
        return [string]::Equals([IO.Path]::GetFullPath($value).TrimEnd('\', '/'),
            [IO.Path]::GetFullPath($Expected).TrimEnd('\', '/'), [StringComparison]::OrdinalIgnoreCase)
    } catch { return $false }
}

function Test-WinSWServiceConfiguration {
    $settings = [System.Xml.XmlReaderSettings]::new()
    $settings.DtdProcessing = [System.Xml.DtdProcessing]::Prohibit
    $settings.MaxCharactersInDocument = 65536
    $reader = [System.Xml.XmlReader]::Create((Join-Path $SkillDir "$ServiceName.xml"), $settings)
    try {
        $document = [System.Xml.XmlDocument]::new()
        $document.XmlResolver = $null
        $document.Load($reader)
        if ($document.SelectNodes('/service/id').Count -ne 1 -or
            $document.SelectNodes('/service/executable').Count -ne 1 -or
            $document.SelectNodes('/service/arguments').Count -ne 1 -or
            $document.SelectNodes('/service/workingdirectory').Count -ne 1 -or
            $document.SelectNodes('/service/startarguments|/service/extension|/service/extensions').Count -ne 0) { return $false }
        $homeNodes = @($document.SelectNodes('/service/env') | Where-Object { $_.GetAttribute('name') -ieq 'CTI_HOME' })
        return ($document.SelectSingleNode('/service/id').InnerText -ceq $ServiceName -and
            $document.SelectSingleNode('/service/executable').InnerText.Trim() -match '^(?:[A-Za-z]:[\\/]|[\\/]{2})[^"%]*[\\/]node\.exe$' -and
            (Test-ServicePathMatch ($document.SelectSingleNode('/service/arguments').InnerText) $DaemonMjs) -and
            (Test-ServicePathMatch ($document.SelectSingleNode('/service/workingdirectory').InnerText) $SkillDir) -and
            $homeNodes.Count -eq 1 -and (Test-ServicePathMatch ($homeNodes[0].GetAttribute('value')) $CtiHome))
    } finally { $reader.Dispose() }
}

function Get-ScopedWindowsService {
    if (-not $UseGlobalWindowsService) { return $null }
    try { $service = Get-Service -Name $ServiceName -ErrorAction Stop }
    catch {
        if ($_.FullyQualifiedErrorId -like 'NoServiceFoundForGivenName,*') { return $null }
        throw 'bridge_windows_service_lookup_failed: status of the registered Windows Service could not be confirmed.'
    }
    $registration = "HKLM:\SYSTEM\CurrentControlSet\Services\$ServiceName"
    try {
        $image = [string](Get-ItemProperty -LiteralPath $registration -Name ImagePath -ErrorAction Stop).ImagePath
        if ((Test-ServicePathMatch $image (Join-Path $SkillDir "$ServiceName.exe")) -and
            (Test-WinSWServiceConfiguration)) { return $service }
        if ($image.Trim().Trim('"') -match '[\\/]nssm\.exe$') {
            $nssm = Get-ItemProperty -LiteralPath (Join-Path $registration 'Parameters') -ErrorAction Stop
            $homeEntries = @($nssm.AppEnvironmentExtra | Where-Object { $_ -match '^CTI_HOME=' })
            if (([string]$nssm.Application).Trim().Trim('"') -match '[\\/]node\.exe$' -and
                (Test-ServicePathMatch ([string]$nssm.AppDirectory) $SkillDir) -and
                (Test-ServicePathMatch ([string]$nssm.AppParameters) $DaemonMjs) -and
                $homeEntries.Count -eq 1 -and (Test-ServicePathMatch ($homeEntries[0].Substring(9)) $CtiHome)) { return $service }
        }
    } catch { }
    throw 'bridge_windows_service_runtime_mismatch: use the Runtime that owns the registered Windows Service.'
}

function Assert-ScopedProcessIds {
    param([string]$BridgeId, [string]$SupervisorId)
    if (((Test-PidAlive $BridgeId) -and -not (Test-BridgePid $BridgeId)) -or
        ((Test-PidAlive $SupervisorId) -and -not (Test-SupervisorPid $SupervisorId))) {
        throw 'bridge_runtime_owner_unconfirmed: a live PID in this state directory could not be bound to this Runtime.'
    }
}

function Ensure-Dirs {
    @('data','logs','runtime','data/messages') | ForEach-Object {
        $dir = Join-Path $CtiHome $_
        if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    }
}

function Ensure-Built {
    if (-not (Test-Path -LiteralPath $DaemonMjs)) {
        Write-Host "Building daemon bundle..."
        Push-Location -LiteralPath $SkillDir
        npm run build
        Pop-Location
    } else {
        $sourceDir = Join-Path $SkillDir 'src'
        if (-not (Test-Path -LiteralPath $sourceDir -PathType Container)) { return }
        $srcFiles = Get-ChildItem -LiteralPath $sourceDir -Filter '*.ts' -Recurse
        $bundleTime = (Get-Item -LiteralPath $DaemonMjs).LastWriteTime
        $stale = $srcFiles | Where-Object { $_.LastWriteTime -gt $bundleTime } | Select-Object -First 1
        if ($stale) {
            Write-Host "Rebuilding daemon bundle (source changed)..."
            Push-Location -LiteralPath $SkillDir
            npm run build
            Pop-Location
        }
    }
}

function Read-Pid {
    $filePid = if (Test-Path -LiteralPath $PidFile) { (Get-Content -LiteralPath $PidFile -Raw).Trim() }
    $statusPid = if (Test-Path -LiteralPath $StatusFile) {
        try {
            [string](Get-Content -LiteralPath $StatusFile -Raw | ConvertFrom-Json).pid
        } catch {}
    }
    if (Test-PidAlive $statusPid) {
        if ((Test-PidAlive $filePid) -and $filePid -ne $statusPid) {
            throw 'bridge_runtime_owner_conflict: state reports two live Bridge PIDs.'
        }
        return $statusPid
    }
    if ($filePid) { return $filePid }
    return $statusPid
}

function Read-SupervisorPid {
    if (Test-Path -LiteralPath $SupervisorPidFile) { return (Get-Content -LiteralPath $SupervisorPidFile -Raw).Trim() }
    return $null
}

function Test-PidAlive {
    param([string]$ProcessIdValue)
    if (-not $ProcessIdValue) { return $false }
    try { $null = Get-Process -Id ([int]$ProcessIdValue) -ErrorAction Stop; return $true }
    catch { return $false }
}

function Get-SupervisorCommand {
    $escapedSupervisorScript = $PSCommandPath.Replace("'", "''")
    return "`$ErrorActionPreference='Stop'; `$OutputEncoding=[System.Text.UTF8Encoding]::new(`$false); [Console]::InputEncoding=[System.Text.UTF8Encoding]::new(`$false); [Console]::OutputEncoding=[System.Text.UTF8Encoding]::new(`$false); & '$escapedSupervisorScript' -Command 'run-supervisor'"
}

function Test-BridgePid {
    param([string]$ProcessIdValue)
    if (-not (Test-PidAlive $ProcessIdValue)) { return $false }

    # Windows can reuse a terminated Bridge PID for an unrelated application.
    # A numeric PID is therefore never enough evidence to block start or stop.
    # Fail closed when command-line inspection is unavailable, rather than
    # risking a false “already running” result or terminating another process.
    try {
        $process = Get-CimInstance Win32_Process -Filter "ProcessId=$([int]$ProcessIdValue)" -ErrorAction Stop
        if ($process.Name -notmatch '^node(?:\.exe)?$') { return $false }
        $commandLine = [string]$process.CommandLine
        if ([string]::IsNullOrWhiteSpace($commandLine)) { return $false }
        # The same binary serves multiple independent bots. Match its exact
        # argument list, not a path substring embedded in another command.
        $expectedDaemon = [regex]::Escape([IO.Path]::GetFullPath($DaemonMjs))
        $pattern = '^\s*(?:"[^"]+"|[^\s"]+)\s+(?:"' + $expectedDaemon + '"|' + $expectedDaemon +
            ')(?:\s+--cti-home-sha256=([a-f0-9]{64}))?\s*$'
        if ($commandLine.Replace('/', '\') -notmatch $pattern) { return $false }
        if ($Matches[1]) { return $Matches[1] -ceq $StateHash }
        # Only the historical default installation / Windows service may
        # predate root markers. Never attach an unmarked child to a second bot.
        return $UseGlobalWindowsService
    } catch {
        return $false
    }
}

function Test-SupervisorPid {
    param([string]$ProcessIdValue)
    if (-not (Test-PidAlive $ProcessIdValue)) { return $false }
    try {
        $process = Get-CimInstance Win32_Process -Filter "ProcessId=$([int]$ProcessIdValue)" -ErrorAction Stop
        if ($process.Name -notmatch '^(?:powershell|pwsh)(?:\.exe)?$') { return $false }
        $commandLine = [string]$process.CommandLine
        $match = [regex]::Match($commandLine, '(?i)\s-EncodedCommand\s+([a-z0-9+/=]+)\s*$')
        if (-not $match.Success) { return $false }
        $decoded = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($match.Groups[1].Value))
        $expected = Get-SupervisorCommand
        return [string]::Equals($decoded, "$expected -RootHash '$StateHash'", [StringComparison]::OrdinalIgnoreCase) -or
            ($UseGlobalWindowsService -and [string]::Equals($decoded, $expected, [StringComparison]::OrdinalIgnoreCase))
    } catch {
        return $false
    }
}

function Stop-PidIfAlive {
    param(
        [string]$ProcessIdValue,
        [string]$Label
    )
    if (-not $ProcessIdValue) { return $false }
    if (-not (Test-PidAlive $ProcessIdValue)) { return $false }
    try {
        $target = Get-Process -Id ([int]$ProcessIdValue) -ErrorAction Stop
        # Hold the process handle across the last ownership check and stop.
        # A PID lookup after the check could select a reused numeric PID.
        $null = $target.Handle
        $ours = if ($Label -eq 'Bridge') { Test-BridgePid $ProcessIdValue } else { Test-SupervisorPid $ProcessIdValue }
        if ($target.HasExited) { return $false }
        if (-not $ours) { throw 'bridge_runtime_owner_unconfirmed: process identity changed before stop.' }
        $target.Kill()
        if (-not $target.WaitForExit(5000)) { throw 'bridge_process_exit_unconfirmed' }
        if ($Label) { Write-Host "$Label stopped" }
        return $true
    } catch {
        $message = $_.Exception.Message
        if ($_.FullyQualifiedErrorId -like '*NoProcessFoundForGivenId*' -or $message -match 'Cannot find a process|process identifier') {
            if ($Label) { Write-Host "$Label was already stopped" }
            return $false
        }
        throw
    } finally { if ($target) { $target.Dispose() } }
}

function Test-StatusRunning {
    if (-not (Test-Path -LiteralPath $StatusFile)) { return $false }
    try {
        $json = Get-Content -LiteralPath $StatusFile -Raw | ConvertFrom-Json
        if ($json.running -ne $true) { return $false }
        if ($json.pid) {
            return Test-BridgePid ([string]$json.pid)
        }
        return $false
    } catch {
        return $false
    }
}

function Show-LastExitReason {
    if (Test-Path -LiteralPath $StatusFile) {
        $json = Get-Content -LiteralPath $StatusFile -Raw | ConvertFrom-Json
        if ($json.lastExitReason) {
            Write-Host "Last exit reason: $($json.lastExitReason)"
        }
    }
}

function Show-FailureHelp {
    Write-Host ""
    Write-Host "Recent logs:"
    if (Test-Path -LiteralPath $LogFile) {
        Get-Content -LiteralPath $LogFile -Tail 20
    } else {
        Write-Host "  (no log file)"
    }
    Write-Host ""
    Write-Host "Next steps:"
    Write-Host "  1. Run diagnostics:  powershell -File `"$SkillDir\scripts\doctor.ps1`""
    Write-Host "  2. Check full logs:  powershell -File `"$SkillDir\scripts\daemon.ps1`" logs 100"
    Write-Host "  3. Rebuild bundle:   cd `"$SkillDir`"; npm run build"
}

function Get-NodePath {
    $nodePath = (Get-Command node -ErrorAction SilentlyContinue).Source
    if (-not $nodePath) {
        Write-Error "Node.js not found in PATH. Install Node.js >= 20."
        exit 1
    }
    return $nodePath
}

function Publish-IsolatedCommandCompletion {
    param([int]$ExitCode)
    if ([string]::IsNullOrWhiteSpace($script:IsolatedCommandCompletionPath)) { return }
    [IO.File]::WriteAllText(
        $script:IsolatedCommandCompletionPath,
        [string]$ExitCode,
        [Text.UTF8Encoding]::new($false))
}

function ConvertTo-WindowsCommandLineArgument {
    param([string]$Value)
    if ($null -eq $Value) { return '""' }
    if ($Value -notmatch '[\s"]') { return $Value }
    # Start-Process on Windows joins ArgumentList into one command line. Quote
    # path-like values explicitly so spaces are not split into extra argv items.
    return '"' + $Value.Replace('"', '\"') + '"'
}

# WinSW / NSSM detection

function Find-ServiceManager {
    # Prefer WinSW, then NSSM
    $winsw = Get-Command 'WinSW.exe' -ErrorAction SilentlyContinue
    if ($winsw) { return @{ type = 'winsw'; path = $winsw.Source } }

    $nssm = Get-Command 'nssm.exe' -ErrorAction SilentlyContinue
    if ($nssm) { return @{ type = 'nssm'; path = $nssm.Source } }

    return $null
}

function Install-WinSWService {
    param([string]$WinSWPath)
    $nodePath = Get-NodePath
    $xmlPath = Join-Path $SkillDir "$ServiceName.xml"

    # Run as current user so the service can access ~/.claude-to-im and Codex login state
    $currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    Write-Host "Service will run as: $currentUser"
    $cred = Get-Credential -UserName $currentUser -Message "Enter password for '$currentUser' (required for Windows Service logon)"
    $plainPwd = $cred.GetNetworkCredential().Password

    # Generate WinSW config XML
    @"
<service>
  <id>$ServiceName</id>
  <name>Claude-to-IM Bridge</name>
  <description>Claude-to-IM bridge daemon</description>
  <executable>$nodePath</executable>
  <arguments>$DaemonMjs</arguments>
  <workingdirectory>$SkillDir</workingdirectory>
  <serviceaccount>
    <username>$currentUser</username>
    <password>$([System.Security.SecurityElement]::Escape($plainPwd))</password>
    <allowservicelogon>true</allowservicelogon>
  </serviceaccount>
  <env name="USERPROFILE" value="$env:USERPROFILE"/>
  <env name="APPDATA" value="$env:APPDATA"/>
  <env name="LOCALAPPDATA" value="$env:LOCALAPPDATA"/>
  <env name="PATH" value="$env:PATH"/>
  <env name="CTI_HOME" value="$CtiHome"/>
  <logpath>$(Join-Path $CtiHome 'logs')</logpath>
  <log mode="append">
    <logfile>bridge-service.log</logfile>
  </log>
  <onfailure action="restart" delay="10 sec"/>
  <onfailure action="restart" delay="30 sec"/>
  <onfailure action="none"/>
</service>
"@ | Set-Content -Path $xmlPath -Encoding UTF8

    # Copy WinSW next to the XML with matching name
    $winswCopy = Join-Path $SkillDir "$ServiceName.exe"
    Copy-Item $WinSWPath $winswCopy -Force

    & $winswCopy install
    Write-Host "Service '$ServiceName' installed via WinSW."
    Write-Host "  Service account: $currentUser"
    Write-Host "Start with:  & `"$winswCopy`" start"
    Write-Host "Or:          sc.exe start $ServiceName"
}

function Install-NSSMService {
    param([string]$NSSMPath)
    $nodePath = Get-NodePath

    # Run as current user so the service can access ~/.claude-to-im and Codex login state
    $currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    Write-Host "Service will run as: $currentUser"
    $cred = Get-Credential -UserName $currentUser -Message "Enter password for '$currentUser' (required for Windows Service logon)"
    $plainPwd = $cred.GetNetworkCredential().Password

    & $NSSMPath install $ServiceName $nodePath $DaemonMjs
    & $NSSMPath set $ServiceName AppDirectory $SkillDir
    & $NSSMPath set $ServiceName ObjectName $currentUser $plainPwd
    & $NSSMPath set $ServiceName AppStdout $LogFile
    & $NSSMPath set $ServiceName AppStderr $LogFile
    & $NSSMPath set $ServiceName AppStdoutCreationDisposition 4
    & $NSSMPath set $ServiceName AppStderrCreationDisposition 4
    & $NSSMPath set $ServiceName Description "Claude-to-IM bridge daemon"
    & $NSSMPath set $ServiceName AppRestartDelay 10000
    & $NSSMPath set $ServiceName AppEnvironmentExtra "USERPROFILE=$env:USERPROFILE" "APPDATA=$env:APPDATA" "LOCALAPPDATA=$env:LOCALAPPDATA" "CTI_HOME=$CtiHome"

    Write-Host "Service '$ServiceName' installed via NSSM."
    Write-Host "  Service account: $currentUser"
    Write-Host "Start with:  nssm start $ServiceName"
    Write-Host "Or:          sc.exe start $ServiceName"
}

# Fallback: Start-Process (no service manager)

function Start-Fallback {
    if (Test-Path -LiteralPath $StopFlagFile) { Remove-Item -LiteralPath $StopFlagFile -Force -ErrorAction SilentlyContinue }
    # Give the supervisor independent file handles. Otherwise daemon restart can
    # inherit an anonymous output pipe and wait forever for EOF.
    # Windows PowerShell 5.1 joins Start-Process ArgumentList without quoting
    # array items. Encode the command so repository paths containing spaces or
    # non-ASCII characters can never be split at the -File boundary.
    $supervisorCommand = (Get-SupervisorCommand) + " -RootHash '$StateHash'"
    $encodedSupervisorCommand = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($supervisorCommand))
    $supervisorArgumentList = @(
        '-NoLogo'
        '-NoProfile'
        '-ExecutionPolicy'
        'Bypass'
        '-EncodedCommand'
        $encodedSupervisorCommand
    )
    $startSupervisorArgs = @{
        FilePath = 'powershell.exe'
        ArgumentList = $supervisorArgumentList
        WorkingDirectory = $SkillDir
        WindowStyle = 'Hidden'
        RedirectStandardOutput = $SupervisorLogFile
        RedirectStandardError = $SupervisorErrorLogFile
        PassThru = $true
    }
    $supervisorProc = Start-ScopedSupervisor $startSupervisorArgs
    return $supervisorProc.Id
}

function Run-SupervisorLoop {
    Ensure-Dirs
    Ensure-Built
    if (Test-Path -LiteralPath $StopFlagFile) { return }
    Set-Content -LiteralPath $SupervisorPidFile -Value $PID

    $nodePath = Get-NodePath
    [System.Environment]::SetEnvironmentVariable('CLAUDECODE', $null)
    [System.Environment]::SetEnvironmentVariable('CTI_HOME', $CtiHome)
    $packagesDir = Split-Path -Parent $SkillDir
    $bundleSuite = Split-Path -Parent $packagesDir
    if ((Split-Path -Leaf $packagesDir) -eq 'packages' -and
        (Test-Path -LiteralPath (Join-Path $bundleSuite 'suite.manifest.json') -PathType Leaf)) {
        [System.Environment]::SetEnvironmentVariable('CODEX_IM_SUITE_ROOT', $bundleSuite)
    }
    $daemonArgument = ConvertTo-WindowsCommandLineArgument $DaemonMjs
    $daemonArgument += " --cti-home-sha256=$StateHash"

    while ($true) {
        if (Test-Path -LiteralPath $StopFlagFile) { break }

        # A stop during automatic restart must not leave an untracked child.
        $spawnLock = Enter-BridgeLock 'spawn' 5000
        try {
            if (Test-Path -LiteralPath $StopFlagFile) { break }
            $proc = Start-Process -FilePath $nodePath `
                -ArgumentList $daemonArgument `
                -WorkingDirectory $SkillDir `
                -WindowStyle Hidden `
                -RedirectStandardOutput $LogFile `
                -RedirectStandardError $ErrorLogFile `
                -PassThru

            Set-Content -LiteralPath $PidFile -Value $proc.Id
        } finally { Exit-BridgeLock $spawnLock }
        Wait-Process -Id $proc.Id -ErrorAction SilentlyContinue

        if (Test-Path -LiteralPath $StopFlagFile) { break }
        Start-Sleep -Seconds 3
    }

    if (Test-Path -LiteralPath $SupervisorPidFile) { Remove-Item -LiteralPath $SupervisorPidFile -Force -ErrorAction SilentlyContinue }
    if (Test-Path -LiteralPath $PidFile) { Remove-Item -LiteralPath $PidFile -Force -ErrorAction SilentlyContinue }
}

# Commands

$commandLock = $null
$stopLock = $null
try {
if ($Command -in @('start','stop','install-service','uninstall-service')) {
    $commandLock = Enter-BridgeLock 'command'
    if ($Command -eq 'stop') { $stopLock = Enter-BridgeLock 'spawn' 5000 }
} elseif ($Command -eq 'run-supervisor') {
    $commandLock = Enter-BridgeLock 'supervisor'
}
if (!$UseGlobalWindowsService -and $Command -in @('start','run-supervisor')) {
    # A secondary bot owns its command/lifetime mutex before checking the
    # installation fence. The updater opens its fence before inspecting bots.
    $fence = $null
    if ([Threading.Mutex]::TryOpenExisting("Global\CodexImSuite.Bridge.Update.$(Get-PathHash $SkillDir)", [ref]$fence)) {
        $fence.Dispose()
        throw 'bridge_lifecycle_busy: the installed Runtime is being updated.'
    }
}
switch ($Command) {
    'start' {
        $existingPid = Read-Pid
        $existingSupervisorPid = Read-SupervisorPid
        Assert-ScopedProcessIds $existingPid $existingSupervisorPid
        if (($existingPid -and (Test-BridgePid $existingPid)) -or ($existingSupervisorPid -and (Test-SupervisorPid $existingSupervisorPid))) {
            Write-Host "Bridge already running"
            if (Test-Path -LiteralPath $StatusFile) { Get-Content -LiteralPath $StatusFile -Raw }
            Publish-IsolatedCommandCompletion 1
            exit 1
        }

        # Check if registered as Windows Service
        $svc = Get-ScopedWindowsService
        Ensure-Dirs
        Ensure-Built
        if ($svc) {
            Write-Host "Starting bridge via Windows Service..."
            Start-Service -Name $ServiceName
            Start-Sleep -Seconds 3

            $newPid = Read-Pid
            if ($newPid -and (Test-BridgePid $newPid) -and (Test-StatusRunning)) {
                Write-Output 'CTI_DAEMON_START_READY_V1'
                Publish-IsolatedCommandCompletion 0
                Write-Host "Bridge started (PID: $newPid, managed by Windows Service)"
                if (Test-Path -LiteralPath $StatusFile) { Get-Content -LiteralPath $StatusFile -Raw }
            } else {
                Write-Host "Failed to start bridge via service."
                Show-LastExitReason
                Show-FailureHelp
                Publish-IsolatedCommandCompletion 1
                exit 1
            }
        } else {
            Write-Host "Starting bridge (background supervisor)..."
            $supervisorPid = Start-Fallback
            Start-Sleep -Seconds 5

            $newPid = Read-Pid
            $newSupervisorPid = Read-SupervisorPid
            if ($newSupervisorPid -and $newSupervisorPid -eq $supervisorPid -and (Test-SupervisorPid $newSupervisorPid) -and $newPid -and (Test-BridgePid $newPid) -and (Test-StatusRunning)) {
                Write-Output 'CTI_DAEMON_START_READY_V1'
                Publish-IsolatedCommandCompletion 0
                Write-Host "Bridge started (PID: $newPid, supervisor: $newSupervisorPid)"
                if (Test-Path -LiteralPath $StatusFile) { Get-Content -LiteralPath $StatusFile -Raw }
            } else {
                Write-Host "Failed to start bridge."
                if (-not $newSupervisorPid -or -not (Test-SupervisorPid $newSupervisorPid)) {
                    Write-Host "  Supervisor exited immediately."
                } elseif (-not $newPid -or -not (Test-BridgePid $newPid)) {
                    Write-Host "  Bridge process exited immediately."
                }
                Show-LastExitReason
                Show-FailureHelp
                Publish-IsolatedCommandCompletion 1
                exit 1
            }
        }
        # 成功回执在完整启动检查后立即发布，避免后续主机输出刷新被后台
        # 句柄拖住；daemon 只会结束短命包装器，不终止受管进程组。
    }

    'stop' {
        $svc = Get-ScopedWindowsService
        $bridgePid = Read-Pid
        $supervisorPid = Read-SupervisorPid
        Assert-ScopedProcessIds $bridgePid $supervisorPid
        Set-Content -LiteralPath $StopFlagFile -Value (Get-Date).ToString('o')
        if ($svc -and $svc.Status -eq 'Running') {
            Write-Host "Stopping bridge via Windows Service..."
            Stop-Service -Name $ServiceName -Force
            Write-Host "Bridge stopped"
            if (Test-Path -LiteralPath $PidFile) { Remove-Item -LiteralPath $PidFile -Force }
        } else {
            if (-not $bridgePid -and -not $supervisorPid) { Write-Host "No bridge running"; break }
            $bridgeStopped = if (Test-BridgePid $bridgePid) { Stop-PidIfAlive $bridgePid 'Bridge' } else { $false }
            if ($bridgePid -and -not $bridgeStopped) {
                Write-Host "Bridge was not running (stale or mismatched PID file)"
            }
            if (Test-SupervisorPid $supervisorPid) {
                [void](Stop-PidIfAlive $supervisorPid 'Supervisor')
            } elseif ($supervisorPid) {
                Write-Host "Supervisor PID did not identify this Bridge; leaving it untouched"
            }
            if (Test-Path -LiteralPath $PidFile) { Remove-Item -LiteralPath $PidFile -Force }
            if (Test-Path -LiteralPath $SupervisorPidFile) { Remove-Item -LiteralPath $SupervisorPidFile -Force }
            if (Test-Path -LiteralPath $StopFlagFile) { Remove-Item -LiteralPath $StopFlagFile -Force -ErrorAction SilentlyContinue }
        }
    }

    'status' {
        $bridgePid = Read-Pid
        $supervisorPid = Read-SupervisorPid

        # Check Windows Service
        $svc = Get-ScopedWindowsService
        if ($svc) {
            Write-Host "Windows Service '$ServiceName': $($svc.Status)"
        }
        if ($supervisorPid -and (Test-SupervisorPid $supervisorPid)) {
            Write-Host "Supervisor process is running (PID: $supervisorPid)"
        }

        if ($bridgePid -and (Test-BridgePid $bridgePid)) {
            Write-Host "Bridge process is running (PID: $bridgePid)"
            if (Test-StatusRunning) {
                Write-Host "Bridge status: running"
            } else {
                Write-Host "Bridge status: process alive but status.json not reporting running"
            }
            if (Test-Path -LiteralPath $StatusFile) { Get-Content -LiteralPath $StatusFile -Raw }
        } elseif (Test-PidAlive $bridgePid) {
            Write-Host 'Bridge PID belongs to an unconfirmed Runtime; leaving state unchanged'
        } else {
            Write-Host "Bridge is not running"
            Show-LastExitReason
        }
    }

    'logs' {
        if (Test-Path -LiteralPath $LogFile) {
            Get-Content -LiteralPath $LogFile -Tail $LogLines | ForEach-Object {
                $_ -replace '(token|secret|password)(["'']?\s*[:=]\s*["'']?)[^\s"]+', '$1$2*****'
            }
        } else {
            Write-Host "No log file found at $LogFile"
        }
    }

    'install-service' {
        if (-not $UseGlobalWindowsService) { throw 'bridge_windows_service_default_home_required' }
        [void](Get-ScopedWindowsService)
        Ensure-Dirs
        Ensure-Built

        $mgr = Find-ServiceManager
        if (-not $mgr) {
            Write-Host "No service manager found. Install one of:"
            Write-Host "  WinSW:  https://github.com/winsw/winsw/releases"
            Write-Host "  NSSM:   https://nssm.cc/download"
            Write-Host ""
            Write-Host "After installing, add it to PATH and re-run:"
            Write-Host "  powershell -File `"$PSCommandPath`" install-service"
            exit 1
        }

        switch ($mgr.type) {
            'winsw' { Install-WinSWService -WinSWPath $mgr.path }
            'nssm'  { Install-NSSMService  -NSSMPath  $mgr.path }
        }
    }

    'uninstall-service' {
        if (-not $UseGlobalWindowsService) { throw 'bridge_windows_service_default_home_required' }
        $svc = Get-ScopedWindowsService
        if (-not $svc) {
            Write-Host "Service '$ServiceName' is not installed."
            exit 0
        }

        if ($svc.Status -eq 'Running') {
            Stop-Service -Name $ServiceName -Force
        }

        $mgr = Find-ServiceManager
        if ($mgr -and $mgr.type -eq 'nssm') {
            & $mgr.path remove $ServiceName confirm
        } else {
            # WinSW or generic
            $winswExe = Join-Path $SkillDir "$ServiceName.exe"
            if (Test-Path $winswExe) {
                & $winswExe uninstall
                Remove-Item $winswExe -Force -ErrorAction SilentlyContinue
                Remove-Item (Join-Path $SkillDir "$ServiceName.xml") -Force -ErrorAction SilentlyContinue
            } else {
                sc.exe delete $ServiceName
            }
        }
        Write-Host "Service '$ServiceName' uninstalled."
    }

    'help' {
        Write-Host "Usage: daemon.ps1 {start|stop|status|logs [N]|install-service|uninstall-service}"
        Write-Host ""
        Write-Host "Commands:"
        Write-Host "  start             Start the bridge daemon"
        Write-Host "  stop              Stop the bridge daemon"
        Write-Host "  status            Show bridge status"
        Write-Host "  logs [N]          Show last N log lines (default 50)"
        Write-Host "  install-service   Install as Windows Service (requires WinSW or NSSM)"
        Write-Host "  uninstall-service Remove the Windows Service"
    }

    'run-supervisor' {
        Run-SupervisorLoop
    }
}
} finally {
    if ($stopLock) { Exit-BridgeLock $stopLock }
    if ($commandLock) { Exit-BridgeLock $commandLock }
}
