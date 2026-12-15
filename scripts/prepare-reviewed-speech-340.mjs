// Preserve the installed speech engine. Only change configuration persistence.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { createReviewedDaemonCandidate } from './lib/reviewed-daemon-candidate.mjs';
import { archiveInput, putArchive } from './lib/development-paths.mjs';
const root = fileURLToPath(new URL('../', import.meta.url));
const readArchive = file => fs.readFileSync(archiveInput(root, file, { allowLegacy: true }));
const runtime = path.join(root, 'packages/bridge-runtime');
const esbuild = createRequire(path.join(runtime, 'scripts/build.js'))('esbuild');
const hash = data => createHash('sha256').update(data).digest('hex');
const name = 'speech-control-cli.mjs';
const old = readArchive('suite-p0-20261214/installed-runtime-fixture/dist/' + name);
const expectedSha256 = 'b968db6b8df71dc3c6331836370729f9659a55e1f8eae60421fa98c3e6f14a9f';
if (hash(old) !== expectedSha256 || esbuild.version !== '0.25.12') throw new Error('Unexpected installed speech image or toolchain.');
const inventory = {
  'src/speech/speech-settings-file.ts': '938c3dec2533329723547717f96d8f6d7296c7a39aa3b460b47bf6909fe915dd',
  'src/speech/speech-control-cli.ts': '31adf3e6d05356cda4d8eeb956b9d653b079efa14400f92d5d92290b9c995c78',
  'src/speech/runtime-config.ts': 'ff4d9bc69ee279c11f2b14bdec93383268624d8c2a8a8af7de93d5f77e18c49b',
  'src/atomic-text-file.ts': '16ffb40411fa543e2cd9502fd823b7284f29c0e85413db671aac3d16a649c8b3',
};
const sources = Object.entries(inventory).map(([file, sha256]) => {
  if (hash(fs.readFileSync(path.join(runtime, file))) !== sha256) throw new Error('Re-review source: ' + file);
  return { path: 'packages/bridge-runtime/' + file, sha256 };
});
const build = await esbuild.build({ absWorkingDir: runtime, write: false, metafile: true, platform: 'node',
  entryPoints: ['src/speech/speech-settings-file.ts'], bundle: true, format: 'iife', target: 'node20',
  globalName: '__ctiSpeechSettings' });
const inputs = Object.keys(build.metafile.inputs).sort().join(',');
if (inputs !== 'src/atomic-text-file.ts,src/speech/speech-settings-file.ts') throw new Error('Unexpected speech writer dependencies.');
const entry = await esbuild.transform(fs.readFileSync(path.join(runtime, 'src/speech/speech-control-cli.ts'), 'utf8'),
  { loader: 'ts', target: 'node20', format: 'esm' });
function block(text, from, until) {
  const start = text.indexOf(from), end = text.indexOf(until, start + from.length);
  if (start < 0 || text.lastIndexOf(from) !== start || end <= start) throw new Error('Ambiguous speech change: ' + from);
  return text.slice(start, end);
}
const baseline = old.toString('utf8');
const command = 'async function runSpeechControlCli(argv) {\n';
const changes = [
  { id: 'speech.writer', before: block(baseline, 'function formatEnvLine(key, value) {', '// src/speech/speech-runtime.ts'),
    after: build.outputFiles[0].text + '\n' },
  { id: 'speech.snapshot', before: command,
    after: block(entry.code, command, '  hydrateProcessEnvironmentFromConfigFile();')
      .replace('openSpeechSettingsWriter(CONFIG_PATH)', '__ctiSpeechSettings.openSpeechSettingsWriter(CONFIG_PATH)') },
  { id: 'speech.save', before: 'saveConfig: (speech) => saveConfig({ ...config, speech }),',
    after: block(entry.code, 'saveConfig: (speech) => ', ',\n') + ',' },
];
const { code, review } = createReviewedDaemonCandidate({ baseline, expectedSha256, changes, sources, toolchain: { esbuild: esbuild.version } });
if (review.candidate !== '72d66d9385aa872820e3110671226f001f70faa5f9de838958e20aa671769d1b' || review.relativeImports.length) throw new Error('Check speech digest and companions: ' + review.candidate);
putArchive(root, 'suite340/candidate/dist/' + name, code);
putArchive(root, 'suite340/speech-review.json', JSON.stringify({ version: '3.4.0', name, ...review }, null, 2) + '\n');
console.log(JSON.stringify({ before: expectedSha256, after: review.candidate, changes: changes.length }));
