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
$approvedBefore = 'cdb65cd45da5a9122fca8891dc089973439cf2c8794b4e171667dca2a9fcd6cc'
$approvedAfter = 'd077f0dade0ed896abc0356c9a7b0b1f32364420fd12b1246765806fe7d1ada0'
if ($approvedAfter -cnotmatch '^[0-9a-f]{64}$' -or $approvedAfter -ceq $approvedBefore) { throw 'No reviewed execution recovery candidate is pinned.' }
$profileDir = [Environment]::GetFolderPath('UserProfile')
$deploymentId = 'execution-recovery'
. (Join-Path $PSScriptRoot 'live-reviewed-daemon-transition.ps1')
