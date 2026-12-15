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

# Only the reviewed transition from the installed private dispatch daemon is allowed.
$approvedBefore = '4c91d7c982aac1e6540db29381aed25c465e0e1c050b13ba8295bae0b2e5900d'
$approvedAfter = '0d504389606f51dfdade55e7cdc23a76973c3baaf4ebd27aa6aa827a235edb73'
if ($approvedAfter -cnotmatch '^[0-9a-f]{64}$' -or $approvedAfter -ceq $approvedBefore) { throw 'No reviewed SDK/card candidate is pinned.' }
$profileDir = [Environment]::GetFolderPath('UserProfile')
$deploymentId = 'sdk-card'
. (Join-Path $PSScriptRoot 'live-reviewed-daemon-transition.ps1')
