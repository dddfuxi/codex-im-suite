import path from 'node:path';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { deepSeekDesktopCommand } from './deepseek-harness-layout.js';

export class RuntimeProcessError extends Error {
  constructor(readonly code: 'cancelled' | 'timeout' | 'output_limit' | 'spawn_failed' | 'cleanup_failed' | 'environment_invalid' | 'invalid_utf8' | 'input_limit') {
    super(`runtime_process_${code}`);
    this.name = code === 'cancelled' ? 'AbortError' : 'RuntimeProcessError';
  }
}

/** Deliberately exclude provider tokens, NODE_OPTIONS and unrelated application credentials. */
export function buildRuntimeProcessEnvironment(source: NodeJS.ProcessEnv = process.env, overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  const allowed = new Set([
    'path', 'pathext', 'systemroot', 'windir', 'comspec', 'temp', 'tmp', 'tmpdir',
    'userprofile', 'home', 'homedrive', 'homepath', 'appdata', 'localappdata',
    'programfiles', 'programfiles(x86)', 'programw6432', 'commonprogramfiles',
    'lang', 'lc_all', 'cti_home', 'cti_unity_project_path',
  ]);
  const result: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) if (allowed.has(key.toLowerCase()) && value !== undefined) result[key] = value;
  result.PYTHONUTF8 = '1';
  result.PYTHONIOENCODING = 'utf-8';
  const names = new Set<string>();
  for (const [name, value] of Object.entries(overrides)) {
    const lower = name.toLowerCase();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name) || names.has(lower) || typeof value !== 'string' || value.includes('\0')
      || ['node_options', 'node_path', 'electron_run_as_node', 'dotnet_startup_hooks', 'dotnet_additional_deps', 'dotnet_shared_store'].includes(lower)) {
      throw new RuntimeProcessError('environment_invalid');
    }
    names.add(lower);
    for (const existing of Object.keys(result)) if (existing.toLowerCase() === lower) delete result[existing];
    result[name] = value;
  }
  if (names.size > 128 || Object.entries(result).reduce((bytes, [name, value]) => bytes + Buffer.byteLength(`${name}=${value}\0`, 'utf8'), 0) > 64 * 1024) {
    throw new RuntimeProcessError('environment_invalid');
  }
  return result;
}

export async function terminateRuntimeProcess(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (!child.pid) return;
  if (process.platform !== 'win32') {
    try { process.kill(-child.pid, 'SIGKILL'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw new RuntimeProcessError('cleanup_failed'); }
    return;
  }
  // taskkill can enumerate a live parent's descendants. An already-exited parent
  // is intentionally not reported as proof that detached descendants were reaped.
  await new Promise<void>((resolve, reject) => {
    const killer = spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], {
      windowsHide: true, stdio: 'ignore', shell: false, env: buildRuntimeProcessEnvironment(),
    });
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (ok) resolve(); else reject(new RuntimeProcessError('cleanup_failed'));
    };
    const timer = setTimeout(() => { killer.kill(); finish(false); }, 3000);
    killer.once('error', () => finish(false));
    killer.once('close', (code) => finish(code === 0));
  });
}

interface RuntimeProcessOptions {
  executable: string;
  args: string[];
  cwd: string;
  signal?: AbortSignal;
  timeoutMs: number;
  maxOutputBytes?: number;
  windowsVerbatimArguments?: boolean;
  /** Explicit service grants. Inherited credentials and loader injection remain blocked. */
  env?: Record<string, string>;
  /** Trusted caller already selected its complete base environment. */
  inheritEnvironment?: false;
  /** Trusted native diagnostics may discard bytes without decoding. Budgets and cleanup still apply. */
  discardOutput?: boolean;
  /** Trusted Runtime-owned request frame. This option is not forwarded from tool arguments. */
  stdinBytes?: Buffer;
}

export function runRuntimeProcess(input: RuntimeProcessOptions) {
  return runBoundedProcess(input, false);
}

/** Only the fixed, locally installed DSH entry may start in Electron's Node mode.
 * Neither the generic launcher nor model-supplied environment values can request this. */
export function runDeepSeekDesktopCli(input: {
  cwd: string; signal?: AbortSignal; timeoutMs: number; stdinBytes: Buffer; apiKey: string;
}) {
  const { cwd, signal, timeoutMs, stdinBytes } = input;
  const system = process.env.SystemRoot || 'C:\\Windows';
  return runBoundedProcess({
    ...deepSeekDesktopCommand(), cwd, signal, timeoutMs, stdinBytes,
    maxOutputBytes: 4 * 1024 * 1024, inheritEnvironment: false,
    env: {
      DSH_HOME: cwd, HOME: cwd, USERPROFILE: cwd, LOCALAPPDATA: cwd, APPDATA: cwd,
      TEMP: cwd, TMP: cwd, SystemRoot: system, WINDIR: system, PATH: path.join(system, 'System32'),
      DO_NOT_TRACK: '1', DEEPSEEK_API_KEY: input.apiKey,
    },
  }, true);
}

/** Bounded process lifecycle; this does not implement an OS filesystem or network sandbox. */
async function runBoundedProcess(input: RuntimeProcessOptions, desktopCli: boolean): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  if (input.signal?.aborted) throw new RuntimeProcessError('cancelled');
  if (input.stdinBytes !== undefined && (!Buffer.isBuffer(input.stdinBytes) || input.stdinBytes.length > 512 * 1024))
    throw new RuntimeProcessError('input_limit');
  const environment = buildRuntimeProcessEnvironment(input.inheritEnvironment === false ? {} : process.env, input.env);
  if (desktopCli) environment.ELECTRON_RUN_AS_NODE = '1';
  const timeoutMs = Number.isFinite(input.timeoutMs) ? Math.max(1, Math.min(900_000, input.timeoutMs)) : 30_000;
  const maxOutputBytes = Number.isFinite(input.maxOutputBytes) ? Math.max(1, Math.min(10 * 1024 * 1024, input.maxOutputBytes!)) : 1024 * 1024;
  return new Promise((resolve, reject) => {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(input.executable, input.args, {
        cwd: input.cwd, env: environment, windowsHide: true,
        shell: false, detached: process.platform !== 'win32', stdio: 'pipe', windowsVerbatimArguments: input.windowsVerbatimArguments,
      });
    } catch { reject(new RuntimeProcessError('spawn_failed')); return; }
    let settled = false;
    let stopping = false;
    let childClosed = false;
    let terminationCompleted = false;
    let stopCode: 'cancelled' | 'timeout' | 'output_limit' | 'invalid_utf8' | undefined;
    let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
    let stdout = '';
    let stderr = '';
    let bytes = 0;
    const finish = (error?: RuntimeProcessError, exitCode?: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(cleanupTimer);
      input.signal?.removeEventListener('abort', abort);
      child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
      if (error) reject(error); else resolve({ exitCode: exitCode ?? 1, stdout, stderr });
    };
    const stop = (code: 'cancelled' | 'timeout' | 'output_limit' | 'invalid_utf8') => {
      if (settled || stopping) return;
      stopping = true;
      stopCode = code;
      void terminateRuntimeProcess(child).then(
        () => {
          if (settled) return;
          terminationCompleted = true;
          if (childClosed) finish(new RuntimeProcessError(code));
          else cleanupTimer = setTimeout(() => finish(new RuntimeProcessError('cleanup_failed')), 3000);
        },
        () => { try { child.kill('SIGKILL'); } catch { /* Preserve uncertain cleanup. */ } finish(new RuntimeProcessError('cleanup_failed')); },
      );
    };
    const abort = () => stop('cancelled');
    const timer = setTimeout(() => stop('timeout'), timeoutMs);
    input.signal?.addEventListener('abort', abort, { once: true });
    if (input.signal?.aborted) abort();
    // Early process exit can cause EPIPE. The child's exit/result still determines
    // the outcome; an incomplete frame cannot commit a native request.
    child.stdin.on('error', () => {});
    child.stdin.end(input.stdinBytes);
    const stdoutDecoder = new TextDecoder('utf-8', { fatal: true });
    const stderrDecoder = new TextDecoder('utf-8', { fatal: true });
    const consume = (chunk: Buffer, isError: boolean) => {
      if (settled || stopping) return;
      bytes += chunk.length;
      if (bytes > maxOutputBytes) { stop('output_limit'); return; }
      if (input.discardOutput) return;
      try {
        const text = (isError ? stderrDecoder : stdoutDecoder).decode(chunk, { stream: true });
        if (isError) stderr += text; else stdout += text;
      } catch { stop('invalid_utf8'); }
    };
    child.stdout.on('data', (chunk: Buffer) => consume(chunk, false));
    child.stderr.on('data', (chunk: Buffer) => consume(chunk, true));
    child.once('error', () => finish(new RuntimeProcessError('spawn_failed')));
    child.once('close', (code) => {
      childClosed = true;
      if (!stopping) {
        try { if (!input.discardOutput) { stdout += stdoutDecoder.decode(); stderr += stderrDecoder.decode(); } }
        catch { finish(new RuntimeProcessError('invalid_utf8')); return; }
        finish(undefined, code ?? 1);
      }
      else if (terminationCompleted && stopCode) finish(new RuntimeProcessError(stopCode));
    });
  });
}

export async function runRuntimeShell(command: string, options: {
  cwd: string; signal?: AbortSignal; timeoutMs: number; powershell?: boolean; env?: Record<string, string>; maxOutputBytes?: number;
}): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  if (process.platform !== 'win32') return runRuntimeProcess({ ...options, executable: '/bin/sh', args: ['-c', command] });
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  return options.powershell
    ? runRuntimeProcess({ ...options, executable: path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), args: [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand',
      Buffer.from('$OutputEncoding = [System.Text.UTF8Encoding]::new($false); [Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false); [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); ' + command, 'utf16le').toString('base64'),
    ] })
    : runRuntimeProcess({ ...options, executable: path.join(systemRoot, 'System32', 'cmd.exe'), args: ['/d', '/s', '/c', `"${command}"`], windowsVerbatimArguments: true });
}

/** Named script parameters stay data; only validated parameter names become PowerShell syntax. */
export async function runRuntimePowerShellFile(scriptPath: string, parameters: Record<string, string | boolean>, options: {
  cwd: string; signal?: AbortSignal; timeoutMs: number; env?: Record<string, string>; maxOutputBytes?: number;
}): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const quote = (value: string) => `'${value.replace(/'/g, "''")}'`;
  const args: string[] = [];
  for (const [name, value] of Object.entries(parameters)) {
    if (!/^[A-Za-z][A-Za-z0-9]*$/.test(name)) throw new RuntimeProcessError('spawn_failed');
    if (value === false) continue;
    args.push(`-${name}`);
    if (value !== true) args.push(quote(value));
  }
  if (process.platform !== 'win32') throw new RuntimeProcessError('spawn_failed');
  return runRuntimeShell(`& ${quote(scriptPath)} ${args.join(' ')}`, { ...options, powershell: true });
}
