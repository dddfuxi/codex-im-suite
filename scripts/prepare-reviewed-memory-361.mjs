// Prepare only. The installed 3.6.0 daemon has a different dependency closure;
// replace the reviewed memory modules, never the rest of the development bundle.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createReviewedDaemonCandidate } from './lib/reviewed-daemon-candidate.mjs';
import { archiveInput, putArchive } from './lib/development-paths.mjs';
const root = fileURLToPath(new URL('../', import.meta.url));
const runtime = path.join(root, 'packages/bridge-runtime');
const esbuild = createRequire(path.join(runtime, 'scripts/build.js'))('esbuild');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const read = file => fs.readFileSync(path.join(root, file));
const expectedSha256 = '60a4c9bf25d28ddba2e5b1486b856df19cf016bbb9a7e52edacde5475ffb2ced';
const baseline = fs.readFileSync(archiveInput(root, 'suite360/candidate/dist/daemon.mjs'), 'utf8');
const built = '1e12d869f65041a82d311b131d3ca58111b133f1068ed85b9d3840d24a0a4d1b';
const dev = read('packages/bridge-runtime/dist/daemon.mjs').toString('utf8');
if (hash(dev) !== built || hash(baseline) !== expectedSha256 || esbuild.version !== '0.25.12') throw new Error('Unreviewed image.');
const sources = [
  {
    "path": "packages/bridge-runtime/src/verified-file.ts",
    "sha256": "8d0aa97dd2fc1e36e51bbe3151d336a6a652ed8989979e16aa4ad15ca150a75c"
  },
  {
    "path": "packages/bridge-runtime/src/agent-home-document.ts",
    "sha256": "6a47de372f10e6c675743dfd6f672ce60898e5fa6ddb21ae2b1e8e482e0a1f15"
  },
  {
    "path": "packages/bridge-runtime/src/human-readable-markdown.ts",
    "sha256": "7276091f290fd96cdf810f21e32e19ce2bf3620cf2f0c43088d07b5b7def55a4"
  },
  {
    "path": "packages/bridge-runtime/src/memory-items/managed-document.ts",
    "sha256": "26ace57ecb5b2169ea93a47e04345f82a238aacff0b2d268c24416c60a17eed0"
  },
  {
    "path": "packages/bridge-runtime/src/knowledge-indexer.ts",
    "sha256": "c9013febeb041e6a962e585d3605d5ab1f6191de467421395567a3c837adb3a4"
  },
  {
    "path": "packages/bridge-runtime/src/knowledge-index-service.ts",
    "sha256": "53b7364f67e1508ebf56b8cf268d35885eeb488336db711562abb5929c7e98e5"
  },
  {
    "path": "packages/bridge-runtime/src/memory-graph.ts",
    "sha256": "22b3900b28e2e5156d91e75f6e0e298493c470c4eb8f09d229b66378edd0da6c"
  },
  {
    "path": "packages/bridge-runtime/src/agent-home.ts",
    "sha256": "df66b30d1d9150ae587b2c83c1479eea310c3a3c6799949515972153797629a4"
  },
  {
    "path": "packages/bridge-runtime/src/human-document-governance.ts",
    "sha256": "8d0fa3c7e6b810f8ed81450c16cf126e205d17f39f13136419b77402a3726ba7"
  },
  {
    "path": "packages/bridge-runtime/src/memory-items/human-readable-projections.ts",
    "sha256": "0de30726b877d7591b6e8ea39117026bec233e3c7419525f1f568790ea74206b"
  },
  {
    "path": "packages/bridge-runtime/src/self-maintenance.ts",
    "sha256": "73c54df7f3eb192ae84d83e287a8ccc536c033cd8e3e683a5dea68f6b459f476"
  },
  {
    "path": "packages/bridge-runtime/src/sticker-semantics/store.ts",
    "sha256": "e029565e21e4946979cf79f3665826462b881dd17de333dbb6cc57454c9ef2a8"
  },
  {
    "path": "packages/bridge-runtime/src/atomic-text-file.ts",
    "sha256": "16ffb40411fa543e2cd9502fd823b7284f29c0e85413db671aac3d16a649c8b3"
  },
  {
    "path": "packages/bridge-runtime/src/memory-items/lifecycle.ts",
    "sha256": "8d341d9d9850f7063dfd789597b12a0ea9d74faaf4390dac5254b0df4773ee35"
  },
  {
    "path": "packages/bridge-runtime/src/artifacts/isolation-lease.ts",
    "sha256": "7a307e54ea4da24739a0711860987a10e092f0f532dda9134f2c8259e2946ed2"
  }
];
for (const file of sources) if (hash(read(file.path)) !== file.sha256) throw new Error('Re-review ' + file.path);
function modules(code) {
  const result = new Map();
  const matches = [...code.matchAll(/^\/\/ src\/([^\n]+)\.ts\n/gmu)];
  for (const [i, m] of matches.entries()) {
    const key = m[1], list = result.get(key) ?? [];
    list.push(code.slice(m.index, matches[i+1]?.index));
    result.set(key, list);
  }
  return (name, slot = 0) => {
    const value = result.get(name)?.[slot];
    if (!value) throw new Error('Missing reviewed region ' + name);
    return value;
  };
}
const prior = modules(baseline), compiled = modules(dev);
const changes = [];
function replace(name, slot, bindings, prefix = '') {
  const before = prior(name,slot);
  let after = compiled(name,slot);
  if (name === 'agent-home') {
    // Keep the installed profile lookup and its private range index exactly.
    const start = before.indexOf('import { createHash as profileHash324 }');
    const end = before.indexOf('function readAgentHomePromptSections(');
    if (start < 0 || end <= start) throw new Error('Unrecognized work profile.');
    after = after.replace('var WORK_PROFILE_QUERY_LIMIT = 700;', () => before.slice(start,end).trimEnd());
  }
  const rebind = text => text.replace(/\b[A-Za-z_$][\w$]*\b/gu, id => Object.hasOwn(bindings,id) ? bindings[id] : id);
  changes.push({id:name.replaceAll('/','.') + '.' + slot, before, after:rebind(prefix + after)});
}
replace('human-readable-markdown', 0, {
  fs12:'ctiMemoryFs', path16:'ctiMemoryPath', MAX_BYTES2:'MEMORY_DOCUMENT_MAX_BYTES',
}, compiled('verified-file') + compiled('agent-home-document'));
replace('memory-items/managed-document',0,{crypto34:'crypto30',fs43:'fs25',path53:'path33'});
replace('knowledge-indexer',1,{crypto35:'crypto31',fs44:'fs26',path54:'path34'});
replace('memory-graph',0,{crypto36:'crypto32',fs45:'fs27',path55:'path35'});
replace('human-document-governance',0,{fs48:'fs29',path58:'path37',crypto39:'crypto34'});
replace('agent-home',1,{fs49:'fs30',path59:'path38'},compiled('memory-items/human-readable-projections'));
replace('knowledge-index-service',1,{fs50:'fs31',path60:'path39',createHash10:'memorySourceHash'},
  'import { createHash as memorySourceHash } from "node:crypto";\n');
replace('self-maintenance',1,{crypto43:'crypto40',fs57:'fs40',path68:'path49',atomicWrite5:'atomicWrite6'});
replace('sticker-semantics/store',1,{crypto46:'crypto43',fs59:'fs42',path71:'path52',atomicWrite7:'atomicWrite8'});
const { code, review } = createReviewedDaemonCandidate({ baseline, expectedSha256, changes, sources, toolchain:{esbuild:esbuild.version} });
if (review.candidate !== 'd12b78f5c2f7d9b394c99f155e4f29f84c5bd067cd6dba15f3606a44284dfa9e' || JSON.stringify(review.relativeImports) !== '["./mcp-credential-maintenance-host.mjs"]') {
  throw new Error('Review bundle or companion: ' + review.candidate);
}
putArchive(root, 'suite361/candidate/dist/daemon.mjs', code);
putArchive(root, 'suite361/review-final.json', JSON.stringify({version:'3.6.1',built,...review},null,2)+'\n');
console.log(JSON.stringify({before:expectedSha256,after:review.candidate,changes:changes.length}));
