import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const scripts = fileURLToPath(new URL('../../packages/bridge-runtime/scripts/', import.meta.url));
const payload = [
  "import fs from 'node:fs'; import path from 'node:path'; import { createHash } from 'node:crypto';",
  "const home = process.env.CTI_HOME; const runtime = path.join(home, 'runtime');",
  "const hash = createHash('sha256').update(home.toUpperCase()).digest('hex');",
  "const write = (name, obj) => fs.writeFileSync(path.join(runtime, name), JSON.stringify(obj));",
  "const bad = ['OPENAI_API_KEY', 'CTI_FEISHU_APP_SECRET', 'CTI_DEFAULT_EXECUTOR_ID', 'CTI_TEST_UNRELATED', 'NODE_OPTIONS'].filter(key => process.env[key]);",
  "write('fixture.json', { marker: process.argv[2] === '--cti-home-sha256=' + hash, bad, id: fs.readFileSync(path.join(home,'config.env'),'utf8').trim() });",
  "write('status.json', { running: true, pid: process.pid });",
  "setInterval(() => write('pulse.json', {pid:process.pid, at:Date.now()}), 200);",
].join('\n');

function invoke(file, command, environment, cwd, updating = false) {
  const installation = createHash('sha256').update(cwd.toUpperCase()).digest('hex');
  const run = "$OutputEncoding=[System.Text.UTF8Encoding]::new($false); [Console]::InputEncoding=$OutputEncoding; [Console]::OutputEncoding=$OutputEncoding; "
    + "function Get-Service {throw 'forbidden_service_access'}; "
    + (updating ? "$fence=[Threading.Mutex]::new($false,'Global\\CodexImSuite.Bridge.Update."+installation+"'); " : "")
    + "try { & '" + file.replaceAll("'", "''") + "' -Command '" + command + "' -Source control_panel -DrainTimeoutMs 0; exit $LASTEXITCODE } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }";
  const args = ['-NoLogo','-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-EncodedCommand',Buffer.from(run,'utf16le').toString('base64')];
  const child = spawn('powershell.exe', args, { cwd, env:environment, windowsHide:true, stdio:['ignore','pipe','pipe'] });
  const result = { out:'', err:'' };
  for (const [stream, key] of [[child.stdout,'out'],[child.stderr,'err']]) {
    stream.setEncoding('utf8').on('data', value => { result[key] = (result[key] + value).slice(-4096); });
  }
  return new Promise((resolve,reject) => {
    const timer = setTimeout(() => { child.kill(); reject(Error('lifecycle timeout: '+command)); }, 22_000);
    child.once('error', err => { clearTimeout(timer); reject(err); });
    child.once('exit', code => { clearTimeout(timer); resolve({ code, ...result }); });
  });
}
const alive = pid => { try { process.kill(pid,0); return true; } catch { return false; } };
const read = file => JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/u,''));
const id = file => Number(fs.readFileSync(file,'utf8').trim());
const ok = result => assert.equal(result.code,0,result.err+' '+result.out);

test('same installation: preflight, parallel roots, duplicate start, crossed process IDs, restart, and independent stop',
  { skip: process.platform !== 'win32', timeout: 95_000 }, async t => {
    const base = fs.realpathSync.native(os.tmpdir());
    const root = fs.mkdtempSync(path.join(base,'cti-bridge-fleet-'));
    const install = path.join(root,'安装 package');
    const cli = path.join(install,'scripts','daemon.ps1');
    fs.mkdirSync(path.dirname(cli),{recursive:true});
    fs.mkdirSync(path.join(install,'dist'));
    for (const entry of ['daemon.ps1','supervisor-windows.ps1','workflow-drain.ps1']) {
      fs.copyFileSync(path.join(scripts,entry),path.join(install,'scripts',entry));
    }
    fs.writeFileSync(path.join(install,'dist','daemon.mjs'),payload);
    const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|SYSTEMDRIVE|COMSPEC|TEMP|TMP|PROGRAMFILES(?:\(X86\))?|PROGRAMW6432|PROGRAMDATA)$/iu.test(key)));
    const profile = path.join(root,'profile');
    fs.mkdirSync(profile);
    const makeBot = name => {
      const home = path.join(root,name);
      const runtime = path.join(home,'runtime');
      fs.mkdirSync(runtime,{recursive:true});
      fs.writeFileSync(path.join(home,'config.env'),'CTI_TEST_ID='+name);
      const env = { ...baseEnv, CTI_HOME:home, USERPROFILE:profile, HOME:profile,
        APPDATA:path.join(profile,'Roaming'), LOCALAPPDATA:path.join(profile,'Local'),
        NODE_OPTIONS:'--no-warnings', OPENAI_API_KEY:'synthetic', CTI_FEISHU_APP_SECRET:'synthetic',
        CTI_DEFAULT_EXECUTOR_ID:'synthetic', CTI_TEST_UNRELATED:'synthetic' };
      const file = entry => path.join(runtime,entry);
      const run = command => invoke(cli,command,env,install);
      const pair = () => [id(file('bridge.pid')),id(file('bridge-supervisor.pid'))];
      return { name, home, file, env, run, pair };
    };
    const a = makeBot('一号 机器人'), b = makeBot('二号');
    const pending = new Set([a,b]);
    t.after(async () => {
      for (const bot of pending) await bot.run('stop').catch(() => {});
      for (const bot of [a,b]) for (const name of ['bridge.pid','bridge-supervisor.pid']) {
        const p = bot.file(name);
        if (fs.existsSync(p) && alive(id(p))) throw Error('preserving fixture with a live process: '+root);
      }
      assert.equal(path.dirname(fs.realpathSync.native(root)),base);
      assert.equal(fs.realpathSync.native(root),root);
      fs.rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:100});
    });
    const fenced = await invoke(cli,'start',a.env,install,true);
    assert.notEqual(fenced.code,0);
    assert.match(fenced.err,/bridge_lifecycle_busy/u);
    assert.equal(fs.existsSync(a.file('bridge-supervisor.pid')),false);
    // A pre-fleet daemon may have the right executable path but no evidence
    // tying it to this secondary state root. Never stop or replace it.
    const legacy = spawn(process.execPath,[path.join(install,'dist','daemon.mjs')],{
      cwd:install, env:a.env, windowsHide:true, stdio:'ignore',
    });
    const exited = new Promise((resolve,reject) => {
      legacy.once('error',reject);
      legacy.once('exit',resolve);
    });
    try {
      for (let i=0; i<100 && !fs.existsSync(a.file('status.json')); i++) await delay(25);
      assert.equal(read(a.file('status.json')).pid,legacy.pid);
      for (const action of ['stop','start']) {
        const result = await a.run(action);
        assert.notEqual(result.code,0);
        assert.match(result.err,/bridge_runtime_owner_unconfirmed/u);
        assert.equal(fs.existsSync(a.file('bridge.stop')),false);
        assert.ok(alive(legacy.pid));
      }
    } finally {
      if (legacy.exitCode === null && legacy.signalCode === null) legacy.kill();
      await exited;
    }
    const starts = await Promise.all([a.run('start'),a.run('start'),b.run('start')]);
    ok(starts[2]);
    assert.equal(starts.slice(0,2).filter(r=>r.code===0).length,1,JSON.stringify(starts));
    const refused = starts.slice(0,2).find(r=>r.code!==0);
    assert.match(refused.err+refused.out,/bridge_lifecycle_busy|Bridge already running/u);
    const first = a.pair(), second = b.pair();
    assert.equal(new Set([...first,...second]).size,4);
    for (const bot of [a,b]) {
      assert.deepEqual(read(bot.file('fixture.json')),{marker:true,bad:[],id:'CTI_TEST_ID='+bot.name});
      assert.equal(read(bot.file('status.json')).pid,bot.pair()[0]);
      assert.ok(bot.pair().every(alive));
      const status = await bot.run('status');
      ok(status);
      assert.match(status.out,/Bridge status: running/u);
      assert.doesNotMatch(status.out+status.err,/forbidden_service_access/u);
    }
    // Cross only fixture-owned identities, including a coherent foreign set.
    for (const names of [['bridge-supervisor.pid'],['bridge.pid','status.json']]) {
      const previous = names.map(name=>fs.readFileSync(a.file(name)));
      try {
        for (const name of names) fs.copyFileSync(b.file(name),a.file(name));
        const crossed = await a.run('stop');
        assert.notEqual(crossed.code,0);
        assert.match(crossed.err,/bridge_runtime_owner_unconfirmed/u);
        assert.equal(fs.existsSync(a.file('bridge.stop')),false);
        assert.ok([...first,...second].every(alive));
      } finally {
        names.forEach((name,i)=>fs.writeFileSync(a.file(name),previous[i]));
      }
    }
    ok(await a.run('restart'));
    const after = a.pair();
    assert.ok(first.every(pid=>!alive(pid)));
    assert.deepEqual(b.pair(),second);
    assert.ok([...after,...second].every(alive));
    ok(await a.run('stop'));
    pending.delete(a);
    assert.ok(after.every(pid=>!alive(pid)));
    const seen = read(b.file('pulse.json')).at;
    await delay(420);
    assert.ok(read(b.file('pulse.json')).at > seen);
    assert.deepEqual(b.pair(),second);
    assert.ok(second.every(alive));
    ok(await b.run('stop'));
    pending.delete(b);
    assert.ok(second.every(pid=>!alive(pid)));
  });
