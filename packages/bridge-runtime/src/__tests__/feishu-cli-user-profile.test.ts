import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function writeSourceConfig(root: string): void {
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'config.json'), `${JSON.stringify({
    apps: [{
      appId: 'cli_test_app',
      appSecret: { source: 'keychain', id: 'appsecret:cli_test_app' },
      brand: 'feishu',
      users: [
        { userOpenId: 'ou_owner', userName: 'Owner' },
        { userOpenId: 'ou_member', userName: 'Member' },
      ],
    }],
  }, null, 2)}\n`, 'utf8');
}

describe('Feishu CLI user profile isolation', { concurrency: false }, () => {
  it('maps different real sender IDs to different profiles and filters copied users', async () => {
    const sourceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-lark-source-'));
    const previousConfigDir = process.env.LARKSUITE_CLI_CONFIG_DIR;
    writeSourceConfig(sourceRoot);
    process.env.LARKSUITE_CLI_CONFIG_DIR = sourceRoot;
    try {
      const { resolveFeishuCliUserConfigDir } = await import('../feishu-cli-user-profile.js');
      const ownerDir = resolveFeishuCliUserConfigDir('ou_owner');
      const memberDir = resolveFeishuCliUserConfigDir('ou_member');
      assert.ok(ownerDir);
      assert.ok(memberDir);
      assert.notEqual(ownerDir, memberDir);
      assert.match(path.basename(ownerDir), /^[a-f0-9]{32}$/u);
      assert.match(path.basename(memberDir), /^[a-f0-9]{32}$/u);
      assert.equal(path.basename(ownerDir), crypto.createHash('sha256').update('ou_owner').digest('hex').slice(0, 32));
      assert.equal(path.basename(memberDir), crypto.createHash('sha256').update('ou_member').digest('hex').slice(0, 32));

      const ownerConfig = JSON.parse(fs.readFileSync(path.join(ownerDir, 'config.json'), 'utf8')) as any;
      const memberConfig = JSON.parse(fs.readFileSync(path.join(memberDir, 'config.json'), 'utf8')) as any;
      assert.deepEqual(ownerConfig.apps[0].users.map((user: any) => user.userOpenId), ['ou_owner']);
      assert.deepEqual(memberConfig.apps[0].users.map((user: any) => user.userOpenId), ['ou_member']);
      assert.doesNotMatch(JSON.stringify(memberConfig), /ou_owner/u);

      // 即使目录已经存在，也不能接受被旧逻辑或外部写入的跨用户 metadata。
      fs.writeFileSync(path.join(memberDir, 'config.json'), JSON.stringify({
        apps: [{ appId: 'cli_test_app', users: [{ userOpenId: 'ou_owner' }] }],
      }), 'utf8');
      assert.equal(resolveFeishuCliUserConfigDir('ou_member'), undefined);
    } finally {
      if (previousConfigDir === undefined) delete process.env.LARKSUITE_CLI_CONFIG_DIR;
      else process.env.LARKSUITE_CLI_CONFIG_DIR = previousConfigDir;
      fs.rmSync(sourceRoot, { recursive: true, force: true });
    }
  });

  it('rejects a symlinked managed profile root instead of escaping runtime state', async () => {
    const sourceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-lark-source-'));
    const escapeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-lark-escape-'));
    const previousConfigDir = process.env.LARKSUITE_CLI_CONFIG_DIR;
    writeSourceConfig(sourceRoot);
    process.env.LARKSUITE_CLI_CONFIG_DIR = sourceRoot;
    try {
      const { CTI_HOME } = await import('../config.js');
      const managedRuntime = path.join(CTI_HOME, 'runtime');
      const managedRoot = path.join(managedRuntime, 'lark-cli-users');
      fs.mkdirSync(managedRuntime, { recursive: true });
      fs.rmSync(managedRoot, { recursive: true, force: true });
      fs.symlinkSync(escapeRoot, managedRoot, 'junction');
      const { resolveFeishuCliUserConfigDir } = await import('../feishu-cli-user-profile.js');
      assert.equal(resolveFeishuCliUserConfigDir('ou_symlink_guard'), undefined);
      assert.equal(fs.readdirSync(escapeRoot).length, 0);
    } finally {
      if (previousConfigDir === undefined) delete process.env.LARKSUITE_CLI_CONFIG_DIR;
      else process.env.LARKSUITE_CLI_CONFIG_DIR = previousConfigDir;
      const { CTI_HOME } = await import('../config.js');
      fs.rmSync(path.join(CTI_HOME, 'runtime', 'lark-cli-users'), { recursive: true, force: true });
      fs.rmSync(sourceRoot, { recursive: true, force: true });
      fs.rmSync(escapeRoot, { recursive: true, force: true });
    }
  });

  it('injects the sender-specific profile into Codex tool environment', async () => {
    const sourceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-lark-source-'));
    const previousConfigDir = process.env.LARKSUITE_CLI_CONFIG_DIR;
    const previousCodexHome = process.env.CODEX_HOME;
    writeSourceConfig(sourceRoot);
    process.env.LARKSUITE_CLI_CONFIG_DIR = sourceRoot;
    try {
      const { buildCodexClientOptionsForTest } = await import('../codex-provider.js');
      const ownerOptions = buildCodexClientOptionsForTest('primary', 'ou_owner');
      const memberOptions = buildCodexClientOptionsForTest('primary', 'ou_member');
      assert.ok(ownerOptions.env.LARKSUITE_CLI_CONFIG_DIR);
      assert.ok(memberOptions.env.LARKSUITE_CLI_CONFIG_DIR);
      assert.notEqual(ownerOptions.env.LARKSUITE_CLI_CONFIG_DIR, memberOptions.env.LARKSUITE_CLI_CONFIG_DIR);
      assert.match(ownerOptions.env.LARKSUITE_CLI_CONFIG_DIR, /lark-cli-users[\\/][a-f0-9]{32}$/u);
      assert.match(memberOptions.env.LARKSUITE_CLI_CONFIG_DIR, /lark-cli-users[\\/][a-f0-9]{32}$/u);
    } finally {
      if (previousConfigDir === undefined) delete process.env.LARKSUITE_CLI_CONFIG_DIR;
      else process.env.LARKSUITE_CLI_CONFIG_DIR = previousConfigDir;
      if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousCodexHome;
      const { CTI_HOME } = await import('../config.js');
      fs.rmSync(path.join(CTI_HOME, 'runtime', 'lark-cli-users'), { recursive: true, force: true });
      fs.rmSync(sourceRoot, { recursive: true, force: true });
    }
  });

  it('keeps ordinary chat available with an empty isolated profile when CLI is unconfigured', async () => {
    const sourceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-lark-source-'));
    const previousConfigDir = process.env.LARKSUITE_CLI_CONFIG_DIR;
    const previousCodexHome = process.env.CODEX_HOME;
    writeSourceConfig(sourceRoot);
    // 模拟当前进程残留了 Owner 的共享目录，但本轮 sender 没有可用隔离配置。
    process.env.LARKSUITE_CLI_CONFIG_DIR = path.join(sourceRoot, 'missing-profile.json');
    try {
      const { buildCodexClientOptionsForTest } = await import('../codex-provider.js');
      const options = buildCodexClientOptionsForTest('primary', 'ou_member_without_profile');
      assert.notEqual(options.env.LARKSUITE_CLI_CONFIG_DIR, process.env.LARKSUITE_CLI_CONFIG_DIR);
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(options.env.LARKSUITE_CLI_CONFIG_DIR, 'config.json'), 'utf8')), { apps: [] });
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(sourceRoot, 'config.json'), 'utf8')).apps[0].users.map((user: any) => user.userOpenId), ['ou_owner', 'ou_member']);
    } finally {
      if (previousConfigDir === undefined) delete process.env.LARKSUITE_CLI_CONFIG_DIR;
      else process.env.LARKSUITE_CLI_CONFIG_DIR = previousConfigDir;
      if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousCodexHome;
      const { CTI_HOME } = await import('../config.js');
      fs.rmSync(path.join(CTI_HOME, 'runtime', 'lark-cli-users'), { recursive: true, force: true });
      fs.rmSync(sourceRoot, { recursive: true, force: true });
    }
  });

  it('uses distinct real SDK clients and thread bindings for different senders', async () => {
    const sourceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-lark-sdk-'));
    const previousConfigDir = process.env.LARKSUITE_CLI_CONFIG_DIR;
    const previousResume = process.env.CTI_CODEX_RESUME_THREADS;
    writeSourceConfig(sourceRoot);
    process.env.LARKSUITE_CLI_CONFIG_DIR = sourceRoot;
    process.env.CTI_CODEX_RESUME_THREADS = 'true';
    try {
      const { CodexProvider } = await import('../codex-provider.js');
      const { PendingPermissions } = await import('../permission-gateway.js');
      const clients: Array<{ env: Record<string, string>; starts: number; resumes: string[] }> = [];
      const provider = new CodexProvider(new PendingPermissions());
      const thread = (id: string) => ({ runStreamed: async () => ({ events: (async function* () {
        yield { type: 'thread.started', thread_id: id };
        yield { type: 'turn.completed', usage: { input_tokens: 0, output_tokens: 0 } };
      })() }) });
      const internals = provider as unknown as { sdk: unknown };
      internals.sdk = { Codex: class {
        private readonly capture;
        constructor(options: { env: Record<string, string> }) {
          this.capture = { env: options.env, starts: 0, resumes: [] as string[] };
          clients.push(this.capture);
        }
        startThread() { this.capture.starts++; return thread(`client-${clients.indexOf(this.capture)}`); }
        resumeThread(id: string) { this.capture.resumes.push(id); return thread(id); }
      } };
      for (const user of ['ou_owner', 'ou_member', 'ou_owner']) {
        const reader = provider.streamChat({
          prompt: 'hello', sessionId: 'same-session', workingDirectory: sourceRoot,
          sourceChannelType: 'feishu', sourceChatId: 'chat-1', sourceUserId: user,
        }).getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          assert.doesNotMatch(value, /"type":"error"/);
        }
      }
      assert.equal(clients.length, 2);
      assert.notEqual(clients[0].env.LARKSUITE_CLI_CONFIG_DIR, clients[1].env.LARKSUITE_CLI_CONFIG_DIR);
      assert.equal(clients[0].starts, 1);
      assert.deepEqual(clients[0].resumes, ['client-0']);
      assert.equal(clients[1].starts, 1);
      assert.deepEqual(clients[1].resumes, []);
      fs.writeFileSync(path.join(clients[0].env.LARKSUITE_CLI_CONFIG_DIR, 'config.json'), '{"apps":[{"users":[{"userOpenId":"ou_member"}]}]}', 'utf8');
      const { resolveFeishuCliUserConfigDir } = await import('../feishu-cli-user-profile.js');
      assert.equal(resolveFeishuCliUserConfigDir('ou_owner', { allowUnconfigured: true }), undefined);
      const failures: unknown[] = [];
      const reader = provider.streamChat({
        prompt: 'hello', sessionId: 'same-session', workingDirectory: sourceRoot,
        sourceChannelType: 'feishu', sourceChatId: 'chat-1', sourceUserId: 'ou_owner',
        onProviderTerminalFailure: failure => { failures.push(failure); },
      }).getReader();
      let wire = '';
      while (true) { const { done, value } = await reader.read(); if (done) break; wire += value; }
      assert.deepEqual(failures, [{ kind: 'codex_sdk', reason: 'startup_failed' }]);
      assert.doesNotMatch(wire, /no isolated Feishu CLI profile|lark-cli-users|ou_owner|ou_member/u);
      assert.deepEqual(wire.trim().split('\n').map(line => JSON.parse(line.replace(/^data: /u, ''))), [
        { type: 'error', data: 'Codex SDK 启动失败，未能生成回复。' },
      ]);
      assert.deepEqual(clients.map(({ starts, resumes }) => ({ starts, resumes })), [
        { starts: 1, resumes: ['client-0'] }, { starts: 1, resumes: [] },
      ]);
    } finally {
      if (previousConfigDir === undefined) delete process.env.LARKSUITE_CLI_CONFIG_DIR;
      else process.env.LARKSUITE_CLI_CONFIG_DIR = previousConfigDir;
      if (previousResume === undefined) delete process.env.CTI_CODEX_RESUME_THREADS;
      else process.env.CTI_CODEX_RESUME_THREADS = previousResume;
      const { CTI_HOME } = await import('../config.js');
      fs.rmSync(path.join(CTI_HOME, 'runtime', 'lark-cli-users'), { recursive: true, force: true });
      fs.rmSync(sourceRoot, { recursive: true, force: true });
    }
  });

  it('runs a real provider turn without CLI config and keeps sender-less Feishu turns out of the shared client', async () => {
    const sourceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-lark-unconfigured-'));
    const previousConfigDir = process.env.LARKSUITE_CLI_CONFIG_DIR;
    process.env.LARKSUITE_CLI_CONFIG_DIR = sourceRoot;
    try {
      const { CodexProvider } = await import('../codex-provider.js');
      const { PendingPermissions } = await import('../permission-gateway.js');
      const clients: Array<Record<string, string>> = [];
      let starts = 0;
      const provider = new CodexProvider(new PendingPermissions());
      (provider as unknown as { sdk: unknown }).sdk = { Codex: class {
        constructor(options: { env: Record<string, string> }) { clients.push(options.env); }
        startThread() {
          starts++;
          return { runStreamed: async () => ({ events: (async function* () {
            yield { type: 'item.completed', item: { type: 'agent_message', text: 'hello' } };
            yield { type: 'turn.completed', usage: { input_tokens: 0, output_tokens: 0 } };
          })() }) };
        }
      } };
      const collect = async (sourceUserId?: string) => {
        const reader = provider.streamChat({
          prompt: 'hello', sessionId: 'unconfigured', workingDirectory: sourceRoot,
          sourceChannelType: 'feishu', sourceUserId,
        }).getReader();
        let wire = '';
        while (true) { const { done, value } = await reader.read(); if (done) break; wire += value; }
        return wire;
      };
      assert.doesNotMatch(await collect('ou_unconfigured_chat'), /"type":"error"/);
      assert.equal(starts, 1);
      assert.equal(clients.length, 1);
      assert.notEqual(clients[0].LARKSUITE_CLI_CONFIG_DIR, sourceRoot);
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(clients[0].LARKSUITE_CLI_CONFIG_DIR, 'config.json'), 'utf8')), { apps: [] });
      assert.match(await collect(), /missing Feishu sender identity/);
      assert.equal(starts, 1);
      assert.equal(clients.length, 1);
    } finally {
      if (previousConfigDir === undefined) delete process.env.LARKSUITE_CLI_CONFIG_DIR;
      else process.env.LARKSUITE_CLI_CONFIG_DIR = previousConfigDir;
      const { CTI_HOME } = await import('../config.js');
      fs.rmSync(path.join(CTI_HOME, 'runtime', 'lark-cli-users'), { recursive: true, force: true });
      fs.rmSync(sourceRoot, { recursive: true, force: true });
    }
  });
});
