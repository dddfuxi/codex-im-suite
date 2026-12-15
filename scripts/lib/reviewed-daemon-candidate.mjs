import { createHash } from 'node:crypto';
import ts from 'typescript';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const isDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);

function checkText(text, allowEmpty = false) {
  if (typeof text !== 'string' || !text.isWellFormed() || text.includes('\0') ||
      (!text.trim() && !(allowEmpty && text === ''))) {
    throw new Error('Expected nonempty, well-formed daemon text without NUL.');
  }
}

// Parse, never load, the candidate. A literal import can be verified without
// resolving paths. A computed import cannot establish a fixed companion set.
function relativeImports(text) {
  const tree = ts.createSourceFile('daemon.mjs', text, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  if (tree.parseDiagnostics.length) throw new Error('Invalid daemon syntax.');
  const names = [];
  // Existing daemons deliberately match the replacement character in a
  // mojibake detector. It is never valid in a new fragment or outside a regex.
  let replacement = text.indexOf('\uFFFD');
  function visit(node) {
    if (replacement >= 0 && ts.isRegularExpressionLiteral(node)) {
      while (replacement >= node.getStart(tree) && replacement < node.end) {
        replacement = text.indexOf('\uFFFD', replacement + 1);
      }
    }
    let specifier;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      specifier = node.moduleSpecifier;
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      specifier = node.arguments[0];
      if (!specifier || !ts.isStringLiteralLike(specifier)) throw new Error('Computed daemon import.');
    }
    if (specifier && /^\.\.?(?:[\\/]|$)/u.test(specifier.text)) names.push(specifier.text);
    ts.forEachChild(node, visit);
  }
  visit(tree);
  if (replacement >= 0) throw new Error('Unexpected replacement character in daemon text.');
  return names.sort();
}

function sourceInventory(sources) {
  if (!Array.isArray(sources) || !sources.length) throw new Error('Missing reviewed source inventory.');
  const seen = new Set();
  return sources.map(source => {
    const { path, sha256 } = source ?? {};
    if (typeof path !== 'string' || !isDigest(sha256) ||
        !path.split('/').every(part => /^[A-Za-z0-9_@-][A-Za-z0-9_@.-]*$/u.test(part) && !part.endsWith('.')) ||
        seen.has(path.toLowerCase())) {
      throw new Error('Invalid or duplicate reviewed source.');
    }
    seen.add(path.toLowerCase());
    return { path, sha256 };
  }).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

// Only a fixed release recipe supplies the reviewed inputs and pins the
// expected output. This module has no file, command-line or deployment API.
export function createReviewedDaemonCandidate({ baseline, expectedSha256, changes, sources, toolchain }) {
  checkText(baseline);
  const original = Buffer.from(baseline, 'utf8');
  if (!isDigest(expectedSha256) || sha256(original) !== expectedSha256) {
    throw new Error('Daemon baseline SHA-256 mismatch.');
  }
  const inventory = sourceInventory(sources);
  const esbuild = toolchain?.esbuild;
  if (typeof esbuild !== 'string' || !/^\d+\.\d+\.\d+$/u.test(esbuild)) {
    throw new Error('Invalid esbuild version.');
  }
  if (!Array.isArray(changes) || !changes.length) throw new Error('Missing reviewed changes.');
  const ids = new Set();
  const edits = changes.map(change => {
    const { id, before, after } = change ?? {};
    if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(id) || ids.has(id)) {
      throw new Error('Invalid or duplicate change id.');
    }
    ids.add(id);
    checkText(before);
    checkText(after, true);
    if (after.includes('\uFFFD')) throw new Error('Replacement character in new daemon fragment.');
    if (before === after) throw new Error('Unchanged daemon fragment: ' + id);
    const from = Buffer.from(before);
    const offset = original.indexOf(from);
    if (offset < 0 || original.indexOf(from, offset + 1) >= 0) {
      throw new Error('Missing or ambiguous daemon fragment: ' + id);
    }
    return { id, offset, from, to: Buffer.from(after) };
  }).sort((a, b) => a.offset - b.offset);

  // All offsets and lengths are UTF-8 bytes, including any BOM and CRLF.
  // Find every anchor in the pinned original, never in an intermediate result.
  const chunks = [];
  const records = [];
  let cursor = 0, delta = 0;
  for (const { id, offset, from, to } of edits) {
    if (offset < cursor) throw new Error('Overlapping daemon fragment: ' + id);
    chunks.push(original.subarray(cursor, offset), to);
    records.push({
      id, offset, length: from.length, candidateOffset: offset + delta, candidateLength: to.length,
      before: sha256(from), after: sha256(to),
    });
    cursor = offset + from.length;
    delta += to.length - from.length;
  }
  chunks.push(original.subarray(cursor));
  const output = Buffer.concat(chunks);
  const code = output.toString('utf8');
  checkText(code);
  if (original.equals(output)) throw new Error('Reviewed edits produced no net change.');
  if (baseline.startsWith('\uFEFF') !== code.startsWith('\uFEFF')) throw new Error('Daemon BOM changed.');

  // Reverse using the final offsets, including zero-length deletions and
  // replacements whose output also appears elsewhere in the bundle.
  const undo = [];
  cursor = 0;
  for (const [index, record] of records.entries()) {
    const start = record.candidateOffset;
    const end = start + record.candidateLength;
    if (!output.subarray(start, end).equals(edits[index].to)) throw new Error('Invalid candidate span.');
    undo.push(output.subarray(cursor, start), edits[index].from);
    cursor = end;
  }
  undo.push(output.subarray(cursor));
  const reversed = sha256(Buffer.concat(undo));
  if (reversed !== expectedSha256) throw new Error('Daemon reversal failed.');
  const imports = relativeImports(baseline);
  if (JSON.stringify(imports) !== JSON.stringify(relativeImports(code))) {
    throw new Error('Relative daemon imports changed.');
  }
  return {
    code,
    review: {
      before: expectedSha256, candidate: sha256(output), reversed, changes: records,
      sources: inventory, toolchain: { esbuild }, relativeImports: imports,
    },
  };
}
