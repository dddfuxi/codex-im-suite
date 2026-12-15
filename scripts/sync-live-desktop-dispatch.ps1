#requires -Version 7.0
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('Prepare','Check','Apply','Verify','Rollback')][string]$Action,
    [Parameter(Mandatory)][string]$StageRoot,
    [string]$ExpectedPlanHash
)
$ErrorActionPreference = 'Stop'
$utf8 = [Text.UTF8Encoding]::new($false, $true)
$OutputEncoding = $utf8
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8
. (Join-Path $PSScriptRoot 'live-reviewed-deployment.ps1')

# Only this reviewed pair is deployable. Neither caller nor plan chooses bytes, roots or target.
$approvedBefore = 'd077f0dade0ed896abc0356c9a7b0b1f32364420fd12b1246765806fe7d1ada0'
$approvedAfter = '4c91d7c982aac1e6540db29381aed25c465e0e1c050b13ba8295bae0b2e5900d'
if ($approvedAfter -cnotmatch '^[0-9a-f]{64}$' -or $approvedAfter -ceq $approvedBefore) { throw 'No reviewed desktop dispatch candidate is pinned.' }
$profileDir = [Environment]::GetFolderPath('UserProfile')
$deploymentId = 'desktop-dispatch'

# JavaScript and .NET use UTF-16 indices. SHA-256 is always computed from strict UTF-8.
# Reject replacements, missing/duplicate wiring and every change outside the three roles.
function Get-DesktopDispatchScopeHash([string]$Original) {
    $scopePath = Join-Path $stage 'desktop-dispatch-scope.json'
    $hash = Get-SafeHash $scopePath
    $scope = ConvertFrom-Json -InputObject (Read-SafeText $scopePath 8192) -AsHashtable -Depth 5
    if ($scope -isnot [Collections.IDictionary] -or $scope.schema -cne 'cti-desktop-dispatch-scope/v1' -or
        $scope.target -cne $relative -or $scope.before -cne $approvedBefore -or $scope.after -cne $approvedAfter -or
        $scope.edits -isnot [array] -or $scope.edits.Count -lt 3 -or $scope.edits.Count -gt 16) {
        throw 'Invalid desktop dispatch scope.'
    }
    $base = Read-SafeText $Original (16 * 1024 * 1024)
    $built = Read-SafeText $candidate (20 * 1024 * 1024)
    function Find-Boundary([string]$Marker) {
        $index = $base.IndexOf($Marker, [StringComparison]::Ordinal)
        if ($index -lt 0 -or $index -ne $base.LastIndexOf($Marker, [StringComparison]::Ordinal)) {
            throw 'Missing or ambiguous desktop dispatch boundary.'
        }
        return $index
    }
    $core = Find-Boundary 'async function handleMessage(adapter, msg, internalDispatch) {'
    $command = Find-Boundary 'async function handleCommand(adapter, msg, text4) {'
    $main = Find-Boundary 'async function main() {'
    $end = Find-Boundary 'var isEntryPoint = (() => {'
    $last = 0
    $added = 0
    $roles = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    foreach ($edit in $scope.edits) {
        if ($edit -isnot [Collections.IDictionary] -or $edit.kind -isnot [string] -or
            $edit.offset -isnot [long] -or $edit.length -isnot [long] -or $edit.offset -le $last -or
            $edit.length -lt 1 -or $edit.length -gt 524288 -or $edit.sha256 -isnot [string]) {
            throw 'Invalid desktop dispatch insertion.'
        }
        $offset = [int]$edit.offset
        $length = [int]$edit.length
        $inScope = ($edit.kind -ceq 'module' -and $offset -eq $main) -or
            ($edit.kind -ceq 'core-observer' -and $offset -gt $core -and $offset -lt $command -and $length -le 16384) -or
            ($edit.kind -ceq 'main-wiring' -and $offset -gt $main -and $offset -lt $end -and $length -le 16384)
        if (!$inScope -or $offset + $added + $length -gt $built.Length -or
            [string]::CompareOrdinal($base, $last, $built, $last + $added, $offset - $last) -ne 0) {
            throw 'Desktop dispatch bytes outside the reviewed insertions changed.'
        }
        $text = $built.Substring($offset + $added, $length)
        $digest = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($utf8.GetBytes($text))).ToLowerInvariant()
        if (!$text.Trim() -or $digest -cne $edit.sha256) { throw 'Desktop dispatch insertion hash changed.' }
        $null = $roles.Add($edit.kind)
        $added += $length
        $last = $offset
    }
    if ($roles.Count -ne 3 -or $base.Length + $added -ne $built.Length -or
        [string]::CompareOrdinal($base, $last, $built, $last + $added, $base.Length - $last) -ne 0 -or
        $hash -cne (Get-SafeHash $scopePath) -or (Get-SafeHash $Original) -cne $approvedBefore -or
        (Get-SafeHash $candidate) -cne $approvedAfter) {
        throw 'Desktop dispatch proof did not reproduce the pinned daemon.'
    }
    return $hash
}
. (Join-Path $PSScriptRoot 'live-reviewed-daemon-transition.ps1')
