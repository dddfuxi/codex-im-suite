$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

# Runtime injects the configured credential only into this service process; stdout is reserved for MCP stdio.
if ([string]::IsNullOrWhiteSpace($env:TAPD_TOKEN)) {
    [Console]::Error.WriteLine('TAPD MCP did not receive its managed credential. Check MCP credential status in the Bridge panel.')
    exit 1
}

& npx.cmd --yes 'tapd-server-cli@0.4.3'
exit $LASTEXITCODE
