import { readMcpCredentialStatus } from './mcp-bridge.js';

async function main(): Promise<void> {
  if (process.argv.length !== 2) throw new Error('invalid_arguments');
  const result = await readMcpCredentialStatus(AbortSignal.timeout(10_000));
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

main().catch(() => {
  process.stdout.write('{"error":"mcp_credential_status_unavailable"}\n');
  process.exitCode = 1;
});
