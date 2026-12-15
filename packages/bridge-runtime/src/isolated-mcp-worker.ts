import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { exchangeMcpStdio, McpStdioTransportError } from './mcp-stdio-transport.js';
import { createAppContainerMcpChild } from './isolated-mcp-pipes.js';

const protocol = 'cti-isolated-mcp-exchange/v1';
const relative = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && !path.isAbsolute(value)
  && !value.includes(':') && !value.includes('\0') && !value.split(/[\\/]/u).some(part => !part || part === '.' || part === '..' || /[. ]$/u.test(part));
const inside = (root: string, target: string) => { const part = path.relative(root, target); return part === '' || part !== '..' && !part.startsWith('..' + path.sep) && !path.isAbsolute(part); };
const failure = (): never => { throw new McpStdioTransportError('protocol_error'); };

async function main() {
  const bin = path.dirname(process.execPath), projection = path.dirname(bin), home = path.join(projection, 'home');
  const inputPath = process.argv[2], expected = process.argv[3];
  if (process.argv.length !== 4 || !inputPath || path.dirname(inputPath).toLowerCase() !== home.toLowerCase()
      || !/^[a-f0-9]{64}$/u.test(expected || '')) failure();
  const stat = fs.lstatSync(inputPath);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 1024 ** 2) failure();
  const bytes = fs.readFileSync(inputPath);
  if (crypto.createHash('sha256').update(bytes).digest('hex') !== expected) failure();
  const input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  const keys = ['protocol', 'executableRelativePath', 'arguments', 'workingDirectory', 'environment', 'method', 'params', 'timeoutMs', 'maxOutputBytes'];
  if (!input || Object.keys(input).length !== keys.length || keys.some(key => !Object.hasOwn(input, key)) || input.protocol !== protocol
      || !relative(input.executableRelativePath) || !Array.isArray(input.arguments) || input.arguments.length > 128
      || input.arguments.some((arg: unknown) => typeof arg !== 'string' || arg.includes('\0'))
      || typeof input.workingDirectory !== 'string' || !path.isAbsolute(input.workingDirectory)
      || !inside(projection, input.workingDirectory) || inside(bin, input.workingDirectory)
      || !/^tools\/(list|call)$/u.test(input.method) || !input.params || typeof input.params !== 'object' || Array.isArray(input.params)
      || !input.environment || typeof input.environment !== 'object' || Array.isArray(input.environment)
      || !Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 1 || input.timeoutMs > 600000
      || !Number.isSafeInteger(input.maxOutputBytes) || input.maxOutputBytes < 1 || input.maxOutputBytes > 16 * 1024 ** 2) failure();
  return await exchangeMcpStdio({ executable: path.join(bin, input.executableRelativePath), args: input.arguments,
    cwd: input.workingDirectory, env: input.environment, method: input.method, params: input.params,
    maxOutputBytes: input.maxOutputBytes, signal: AbortSignal.timeout(input.timeoutMs),
    createChild: createAppContainerMcpChild,
    // This worker is itself a native Job member. The outer owner alone verifies
    // tree cleanup after the worker exits; no host taskkill fallback is allowed.
    terminateChild: async child => { if (child.exitCode === null && child.signalCode === null && !child.kill()) throw new Error('child_termination_failed'); },
  });
}

void main().then(result => ({ protocol, ok: true, result }), error => ({ protocol, ok: false,
  error: error instanceof McpStdioTransportError ? error.code : error?.name === 'TimeoutError' ? 'timeout' : 'protocol_error' })).then(value => {
  process.stdout.write(JSON.stringify(value), () => process.exit(0));
});
