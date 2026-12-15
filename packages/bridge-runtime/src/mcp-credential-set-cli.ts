import process from 'node:process';
import { emitKeypressEvents, type Key } from 'node:readline';
import { canStoreMcpCredential, getMcpCredentialStageScope, setLocalMcpCredentialDelegation } from './mcp-bridge.js';
import { MAX_MCP_CREDENTIAL_BYTES, resolveMcpCredentialVaultRoot, stageMcpCredentialVault, writeMcpCredentialVault } from './mcp-credential-vault.js';

class SetCredentialCliError extends Error {
  constructor(readonly code: 'usage' | 'unsupported' | 'tty_required' | 'binding_denied' | 'input_cancelled' | 'invalid_input') { super(code); }
}

/** Interactive console only. Do not accept secrets via argv, environment variables or an ordinary shell pipe. */
function readHidden(): Promise<string> {
  const input = process.stdin;
  if (!input.isTTY || !process.stderr.isTTY || typeof input.setRawMode !== 'function') {
    return Promise.reject(new SetCredentialCliError('tty_required'));
  }
  return new Promise<string>((resolve, reject) => {
    const wasRaw = input.isRaw;
    let value = '';
    let bytes = 0;
    let finished = false;
    const finish = (error?: SetCredentialCliError) => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      input.removeListener('keypress', onKey);
      input.removeListener('end', cancel);
      input.removeListener('error', cancel);
      process.removeListener('SIGINT', cancel);
      input.pause();
      try { input.setRawMode(wasRaw); } catch { /* A disconnected console cannot echo input. */ }
      process.stderr.write('\n');
      if (error) reject(error);
      else resolve(value);
      value = '';
    };
    const cancel = () => finish(new SetCredentialCliError('input_cancelled'));
    const onKey = (text: string | undefined, key: Key) => {
      if (key.ctrl && (key.name === 'c' || key.name === 'd') || key.name === 'escape') return cancel();
      if (key.name === 'return' || key.name === 'enter') {
        return finish(value.trim() ? undefined : new SetCredentialCliError('invalid_input'));
      }
      if (key.name === 'backspace') {
        const chars = Array.from(value);
        const last = chars.pop();
        if (last) { bytes -= Buffer.byteLength(last); value = chars.join(''); }
        return;
      }
      if (!text || key.ctrl || key.meta || /[\p{Cc}\p{Surrogate}]/u.test(text)) return;
      bytes += Buffer.byteLength(text);
      if (bytes > MAX_MCP_CREDENTIAL_BYTES) return finish(new SetCredentialCliError('invalid_input'));
      value += text;
    };
    const timeout = setTimeout(cancel, 5 * 60_000);
    try {
      input.setRawMode(true);
      emitKeypressEvents(input);
      input.on('keypress', onKey);
      input.once('end', cancel);
      input.once('error', cancel);
      process.once('SIGINT', cancel);
      process.stderr.write('请粘贴凭证并按回车（输入不会显示；Ctrl+C 取消）：');
      input.resume();
    } catch { cancel(); }
  });
}

async function main() {
  const argv = process.argv.slice(2);
  const validId = (value: string) => /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/u.test(value);
  const validName = (value: string) => /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u.test(value);
  if (process.platform !== 'win32') throw new SetCredentialCliError('unsupported');
  const root = resolveMcpCredentialVaultRoot();
  if (argv[0] === '--delegate' || argv[0] === '--revoke') {
    if (argv.length !== 2 || !validId(argv[1]!)) throw new SetCredentialCliError('usage');
    if (!process.stdin.isTTY || !process.stderr.isTTY) throw new SetCredentialCliError('tty_required');
    const action = argv[0] === '--delegate' ? 'delegate' : 'revoke';
    if (!setLocalMcpCredentialDelegation(argv[1]!, action)) throw new SetCredentialCliError('binding_denied');
    process.stdout.write(JSON.stringify({ ok: true, status: action === 'delegate' ? 'delegated' : 'revoked' }) + '\n');
    return;
  }
  const staged = argv[0] === '--stage';
  const pair = staged ? argv.slice(1) : argv;
  if (pair.length !== 2 || !validId(pair[0]!) || !validName(pair[1]!)) throw new SetCredentialCliError('usage');
  const [id, name] = pair as [string, string];
  if (staged) {
    const scope = getMcpCredentialStageScope(id, name);
    if (!scope) throw new SetCredentialCliError('binding_denied');
    const value = await readHidden();
    if (getMcpCredentialStageScope(id, name) !== scope) throw new SetCredentialCliError('binding_denied');
    await stageMcpCredentialVault(root, id, name, value, AbortSignal.timeout(20_000), scope);
    process.stdout.write('{"ok":true,"status":"staged"}\n');
    return;
  }
  if (!canStoreMcpCredential(id, name)) throw new SetCredentialCliError('binding_denied');
  const value = await readHidden();
  // Authorization is checked again after the interactive wait in case the manifest changed.
  if (!canStoreMcpCredential(id, name)) throw new SetCredentialCliError('binding_denied');
  await writeMcpCredentialVault(root, id, name, value, AbortSignal.timeout(20_000));
  process.stdout.write('{"ok":true,"status":"stored"}\n');
}

void main().catch(error => {
  const code = error instanceof SetCredentialCliError ? error.code : 'store_failed';
  const messages: Record<string, string> = {
    usage: '用法：node mcp-credential-set-cli.mjs [--stage] <服务 ID> <凭证名称>，或 --delegate/--revoke <服务 ID>',
    unsupported: '此录入入口仅支持 Windows 当前用户。',
    tty_required: '请在本机交互式终端运行，凭证只在隐藏提示中录入。',
    binding_denied: '当前版本的服务清单未授权保存此凭证。',
    input_cancelled: '已取消录入。',
    invalid_input: '凭证为空、过长或包含不受支持的字符。',
    store_failed: '保存失败，请核对当前 Windows 用户、状态目录和凭证库。',
  };
  process.stderr.write(`${messages[code]}\n`);
  process.exitCode = 1;
});
