import { createHash } from 'node:crypto';

// Hash the exact reviewed spans, including their final newline. A changed esbuild
// binding or unrelated edit inside either span needs a new review, not a rebase.
const spans = [
  {
    id: 'documents.coverage',
    start: 'function createFeishuCloudDocumentHost(options2) {',
    end: 'function explainBlocker(reason, scopes = []) {',
    before: '8411bab0c24bbf91cd29cb1385f0d08e60a9d4d877972753290a7c9ca0e46835',
    after: '1176f2bb2da3c7c49b81033a664ed6d79e2b0450cbf64a8205ce274acf56c308',
  },
  {
    id: 'documents.table-readers',
    start: 'async function readLink(link2, accessToken, config2, fetchImpl) {',
    end: 'async function readApiPayload(response2) {',
    before: '1be3430f39a09c23104f85850c2b9d9303fcb104554dce708b71239c2a45878c',
    after: 'cbffde3741fe2d7c993e3a6817b96922e2962cf4194375ac5e2a9982a26230be',
  },
];

function anchor(text, signature) {
  const name = signature.split('(')[0].split(' ').at(-1);
  const matches = [...text.matchAll(new RegExp('^(?:async )?function ' + name + '\\(', 'gm'))];
  if (matches.length !== 1 || !text.startsWith(signature + '\n', matches[0].index)) {
    throw new Error('Missing, ambiguous or changed document anchor: ' + name);
  }
  return matches[0].index;
}

function extract(text, span, side) {
  const start = anchor(text, span.start);
  const end = anchor(text, span.end);
  const fragment = text.slice(start, end);
  if (end <= start || createHash('sha256').update(fragment).digest('hex') !== span[side]) {
    throw new Error('Unreviewed daemon fragment: ' + span.id + ' ' + side);
  }
  return fragment;
}

export function documentChanges(baseline, built) {
  return spans.map(span => ({
    id: span.id,
    before: extract(baseline, span, 'before'),
    after: extract(built, span, 'after'),
  }));
}
