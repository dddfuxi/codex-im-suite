import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname,'../..');
const digest = value => createHash('sha256').update(value).digest('hex');
const daemon = [
  "import {createRequire} from 'node:module'; const require = createRequire(import.meta.url);",
  "const CTI_HOME2 = 'fixture-state', CTI_HOME = 'wrong-state';",
  "const binding = { id:'b', active:true, chatId:'oc_1', chatType:'p2p', channelType:'feishu', codepilotSessionId:'s', workingDirectory:'C:/fixture' };",
  "const store = { getSetting:key=>key === 'bridge_feishu_enabled' ? 'true' : 'ou_1', getChannelBinding:()=>binding, getSession:()=>({id:'s',working_directory:binding.workingDirectory}) };",
  'let context;',
  'function getBridgeContext() { return context; }',
  'function canResumeBinding(value) { return value === binding; }',
  'const __ctiComputerInspection = (() => { function isFreshFeishuPrivateUserText(){return false;} return {runComputerInspection:()=>1}; })();',
  'function buildScheduledTaskActor() {}',
  'async function handleMessage(adapter, msg, internalDispatch) {',
  '  const ownerMessage = msg.owner;',
  "  if (msg.text === '/inspect') {",
  '    const text = await __ctiComputerInspection.runComputerInspection(msg, buildScheduledTaskActor(msg), getBridgeContext().scheduledTasks);',
  '    return text;',
  '  }',
  '  const truncated = msg.truncated, effectiveBinding = msg.transient ? { workingDirectory:"elsewhere" } : binding;',
  '  const usesTransientWorkspaceOverride = effectiveBinding.workingDirectory !== binding.workingDirectory;',
  '  return isFreshFeishuPrivateUserText(msg);',
  '}',
  'async function handleCommand(adapter, msg, text4) { return isFreshFeishuPrivateUserText(msg); }',
  'async function main() {',
  '  const feishuCloudDocuments = {}, feishuCliUserAuth = {};',
  '  context = { store,',
  '    feishuCloudDocuments,',
  '    feishuCliUserAuth,',
  '  };',
  '  return context.feishuDesktopDispatch.rows;',
  '}',
  'var isEntryPoint = (() => { return false; })();',
  'export { handleCommand, handleMessage, main };',
].join('\n');

test('desktop staging connects the two real Core observers to one fake private transport, keeps the original turn and rejects new dependencies',
  {skip:process.platform !== 'win32'}, async t => {
    const fixture = await mkdtemp(path.join(os.tmpdir(),'cti-desktop-build-'));
    t.after(() => rm(fixture,{recursive:true,force:true,maxRetries:5,retryDelay:100}));
    const put = async (name, text) => {
      const target = path.join(fixture,name);
      await mkdir(path.dirname(target),{recursive:true});
      await writeFile(target,text);
    };
    const read = name => readFile(path.join(root,name),'utf8');
    const original = path.join(fixture,'installed/dist/daemon.mjs');
    await put('installed/dist/daemon.mjs',daemon);
    await mkdir(path.join(fixture,'tmp'));
    const prepare = (await read('scripts/prepare-live-desktop-dispatch.mjs'))
      .replace(/^const approvedBefore = '.+';/m, "const approvedBefore = '"+digest(daemon)+"';")
      .replace(/^const installed = .*;$/m, () => 'const installed = '+JSON.stringify(original)+';');
    assert.ok(!prepare.includes('homedir()') && prepare.includes(digest(daemon)));
    await put('scripts/prepare-live-desktop-dispatch.mjs',prepare);
    const script = 'scripts/build-live-desktop-dispatch.mjs';
    const source = (await read(script))
      .replace("'esbuild'", JSON.stringify(import.meta.resolve('esbuild')))
      .replace("'typescript'", JSON.stringify(import.meta.resolve('typescript')));
    await put(script,source);
    for (const name of ['feishu-desktop-dispatch.ts','mcp-credential-maintenance-policy.ts']) {
      const filename = 'packages/bridge-core/src/lib/bridge/application/'+name;
      await put(filename,await read(filename));
    }
    const transport = 'packages/bridge-runtime/src/feishu-desktop-transport.ts';
    const fake = [
      "import path from 'node:path';",
      'export function createFeishuDesktopDispatch(home: string) {',
      "  if (path.basename(home) !== 'fixture-state') throw new Error('wrong state root');",
      '  const rows = [];',
      "  return { rows, observe: async event => { rows.push(event); throw new Error('transport_failure'); } };",
      '}',
    ].join('\n');
    await put(transport,fake);
    const {buildDesktopDispatchStage} = await import(pathToFileURL(path.join(fixture,script)));
    const stage = path.join(fixture,'tmp/new');
    const built = await buildDesktopDispatchStage(stage);
    const proof = JSON.parse(await readFile(built.scopePath,'utf8'));
    assert.deepEqual(proof.edits.map(e=>e.kind),['core-observer','core-observer','module','main-wiring']);
    assert.equal(await readFile(original,'utf8'),daemon);
    const {handleMessage,handleCommand,main} = await import(pathToFileURL(built.candidate));
    const rows = await main();
    const adapter = {channelType:'feishu',isRunning:()=>true,isAuthorized:()=>true};
    const msg = {address:{chatType:'p2p',channelType:'feishu',chatId:'oc_1',userId:'ou_1'},
      raw:{feishuSender:{senderType:'user',chatType:'p2p',openId:'ou_1'}}, owner:true, timestamp:Date.now(),
      text:'查看进度',messageId:'om_1',feishuLivePrivateUserText:true};
    assert.equal(await handleMessage(adapter,msg),true);
    assert.equal(await handleCommand(adapter,msg),true);
    assert.equal(await handleMessage(adapter,{...msg,text:'/inspect',messageId:'om_2'}),1);
    await handleMessage(adapter,msg,true);
    await handleMessage(adapter,{...msg,text:'/inspect'},true);
    for (const patch of [{owner:false},{truncated:true},{transient:true},{address:{...msg.address,chatType:'group'}}]) {
      await handleMessage(adapter,{...msg,...patch});
    }
    assert.deepEqual(rows.map(row=>row.text),['查看进度','只读电脑巡检']);
    await put(transport, "import './main.js';\n"+fake);
    await assert.rejects(buildDesktopDispatchStage(path.join(fixture,'tmp/unexpected')), /Unexpected desktop dependency/);
  });
