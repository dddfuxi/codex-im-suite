// Compile only the private desktop projection. This generates a new, reviewable
// stage; it never runs the dispatch transport or replaces an installed file.
import { readFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import ts from 'typescript';
import { prepareDesktopDispatchStage } from './prepare-live-desktop-dispatch.mjs';

const root = path.resolve(import.meta.dirname, '..');
const runtime = path.join(root, 'packages/bridge-runtime/src');
const application = path.join(root, 'packages/bridge-core/src/lib/bridge/application');
const transport = 'feishu-desktop-transport.ts';
const observer = 'core-observer.ts';
const freshness = 'mcp-credential-maintenance-policy.ts';

function freshnessSource() {
  const source = readFileSync(path.join(application, freshness), 'utf8');
  const tree = ts.createSourceFile(freshness, source, ts.ScriptTarget.Latest, true);
  const declarations = tree.statements.filter(s => ts.isFunctionDeclaration(s)
    && s.name?.text === 'isFreshFeishuPrivateUserText' && s.body
    && s.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword));
  if (declarations.length !== 1) throw new Error('Missing or ambiguous private message check.');
  return declarations[0].getText(tree);
}

// The prior bundle already owns the context, router, and Node ESM createRequire.
// Never bundle a second Bridge singleton or follow an unreviewed dependency.
const allowed = new Map([
  [transport, new Set(['feishu-desktop-dispatch.ts','feishu-desktop-board.ts','runtime-process.ts','strict-json-record.ts'])],
  ['feishu-desktop-dispatch.ts', new Set(['json-file-repository.ts','strict-json-record.ts','feishu-private-text.ts','feishu-desktop-board.ts'])],
  ['feishu-desktop-board.ts', new Set(['atomic-text-file.ts'])],
  ['feishu-private-text.ts', new Set()],
  ['json-file-repository.ts', new Set(['atomic-text-file.ts'])],
  ['atomic-text-file.ts', new Set()],
  ['strict-json-record.ts', new Set()],
  ['runtime-process.ts', new Set()],
]);

export async function desktopModule() {
  const result = await build({
    absWorkingDir: root, bundle: true, write: false, platform: 'node', format: 'iife',
    globalName: '__ctiDesktop', target: 'node20', charset: 'utf8', legalComments: 'none',
    tsconfigRaw: { compilerOptions: { alwaysStrict: true } }, logLevel: 'silent',
    define: { 'import.meta.url': '__ctiDesktopModuleUrl' },
    stdin: {
      contents: [
        "export { createFeishuDesktopDispatch } from 'desktop-transport';",
        "export { observeFeishuDesktopDispatch } from 'desktop-observer';",
        "export { isFreshFeishuPrivateUserText } from 'desktop-freshness';",
      ].join('\n'), loader: 'ts', sourcefile: 'desktop-dispatch-entry.ts',
    },
    plugins: [{ name: 'reviewed-desktop-dispatch', setup(b) {
      b.onResolve({filter: /.*/}, args => {
        const local = name => ({path:name, namespace:'desktop'});
        if (args.importer === '<stdin>' || args.importer === 'desktop-dispatch-entry.ts') {
          if (args.path === 'desktop-transport') return local(transport);
          if (args.path === 'desktop-observer') return local(observer);
          if (args.path === 'desktop-freshness') return local(freshness);
        }
        if (args.importer === observer) {
          if (['../channel-router.js','../context.js'].includes(args.path)) return local('bridge-bindings.ts');
          if (args.path === './mcp-credential-maintenance-policy.js') return local(freshness);
        }
        if (allowed.has(args.importer)) {
          if (args.path.startsWith('node:') && isBuiltin(args.path)) return {path:args.path, external:true};
          const name = /^\.\/([\w-]+)\.js$/u.exec(args.path)?.[1] + '.ts';
          if (allowed.get(args.importer).has(name)) return local(name);
        }
        throw new Error('Unexpected desktop dependency: '+args.importer+' -> '+args.path);
      });
      b.onLoad({filter: /.*/, namespace:'desktop'}, ({path:name}) => {
        const contents = name === 'bridge-bindings.ts'
          ? 'export const { getBridgeContext, canResumeBinding } = __ctiDesktopBridge;'
          : name === freshness ? freshnessSource()
          : name === observer ? readFileSync(path.join(application, 'feishu-desktop-dispatch.ts'), 'utf8')
          : readFileSync(path.join(runtime, name), 'utf8');
        return { contents, loader:'ts' };
      });
    } }],
  });
  if (result.warnings.length || result.outputFiles.length !== 1) throw new Error('Unexpected desktop build output.');
  return [
    '// Private desktop dispatch (reviewed narrow build).',
    'const __ctiDesktopBridge = { getBridgeContext, canResumeBinding };',
    'const __ctiDesktopModuleUrl = import.meta.url;',
    result.outputFiles[0].text,
    'const { observeFeishuDesktopDispatch, isFreshFeishuPrivateUserText } = __ctiDesktop;',
    '',
  ].join('\n');
}

export async function buildDesktopDispatchStage(stage) {
  return prepareDesktopDispatchStage({stage, edits:[
    {kind:'module', anchor:'async function main() {', position:'before', text:await desktopModule()},
    {kind:'core-observer', position:'before',
      anchor:'    const text = await __ctiComputerInspection.runComputerInspection(msg, buildScheduledTaskActor(msg), getBridgeContext().scheduledTasks);',
      text:'    if (!internalDispatch) observeFeishuDesktopDispatch(adapter, msg, ownerMessage);\n'},
    {kind:'core-observer', position:'after',
      anchor:'  const usesTransientWorkspaceOverride = effectiveBinding.workingDirectory !== binding.workingDirectory;',
      text:'\n  if (!internalDispatch && !truncated && !usesTransientWorkspaceOverride) observeFeishuDesktopDispatch(adapter, msg, ownerMessage, effectiveBinding);'},
    {kind:'main-wiring', position:'after', anchor:'    feishuCloudDocuments,\n    feishuCliUserAuth,',
      text:"\n    feishuDesktopDispatch: process.platform === 'win32' ? __ctiDesktop.createFeishuDesktopDispatch(CTI_HOME2) : void 0,"},
  ]});
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 3) throw new Error('Usage: node scripts/build-live-desktop-dispatch.mjs <new suite tmp stage>');
  console.log(JSON.stringify(await buildDesktopDispatchStage(process.argv[2])));
}
