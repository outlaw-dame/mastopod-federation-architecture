import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { PublicContentMapping } from '../src/search/mappings/PublicContentMapping.js';
import { PublicAuthorMapping } from '../src/search/mappings/PublicAuthorMapping.js';

if (process.env.CI !== 'true' || process.env.PAPEL_CODEC_PROOF !== 'confirmed') {
  throw new Error('Disposable codec qualification only');
}
const origin = 'http://127.0.0.1:19202';
const count = 3600;
const arms = [
  { name: 'lz4', codec: 'default' },
  { name: 'zlib', codec: 'best_compression' },
  { name: 'zstd1', codec: 'zstd', level: 1 },
  { name: 'zstd3', codec: 'zstd', level: 3 },
  { name: 'nodict1', codec: 'zstd_no_dict', level: 1 },
  { name: 'nodict3', codec: 'zstd_no_dict', level: 3 },
] as const;
type Arm = typeof arms[number];
const textVariants = [
  'A public post about open social web and federation.',
  '日本語の公開投稿と分散型ソーシャルネットワーク。',
  'Une publication publique sur la recherche et les communautés.',
  'Un artículo público sobre interoperabilidad y privacidad.',
  'مقال عام حول البحث والشبكات الاجتماعية.',
  'Community discussion about accessible public conversations. 🌱',
];
const timestamp = '2026-12-13T00:00:00.000Z';
async function request(path: string, method = 'GET', body?: unknown, ndjson = false): Promise<any> {
  const res = await fetch(origin + path, {
    method, signal: AbortSignal.timeout(60_000),
    ...(body === undefined ? {} : { headers: {'content-type': ndjson ? 'application/x-ndjson' : 'application/json'}, body: ndjson ? String(body) : JSON.stringify(body) }),
  });
  if (!res.ok) throw new Error(method + ' ' + path + ' status ' + res.status + ': ' + (await res.text()).slice(0, 300));
  return res.json();
}
function document(i: number, author: boolean) {
  const id = 'fixture-' + String(i).padStart(6, '0');
  if (author) return { stableAuthorId: id, canonicalAccountId: id, displayName: 'Public author ' + i,
    summaryText: textVariants[i % textVariants.length], searchConsentPublic: true, updatedAt: timestamp };
  const text = textVariants[i % textVariants.length] + ' Reference ' + i + (i % 12 === 0 ? ' ' + textVariants.join(' ').repeat(16) : '');
  return { stableDocId: id, text, textRaw: text, author: {canonicalId: 'author-' + (i % 120)},
    isDeleted: false, createdAt: timestamp, indexedAt: timestamp,
    tags: ['public', 'topic-' + (i % 19)], protocolPresence: [i % 2 === 0 ? 'ap' : 'at'],
    ...(i % 12 === 0 ? {contentKind: 'article', title: 'Public article ' + i, summary: textVariants[0]} : {}) };
}
function percentile(xs: number[], p: number) {
  const sorted = [...xs].sort((a,b)=>a-b);
  return sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)]!;
}
const baseline = new Map<string, unknown>();
async function run(arm: Arm, author: boolean, round: number) {
  const type = author ? 'author' : 'content';
  const index = 'papel-codec-ci-' + type + '-' + arm.name + '-' + round;
  const source = author ? PublicAuthorMapping : PublicContentMapping;
  const mapping = { ...source, settings: { ...source.settings, index: {
    ...source.settings.index, number_of_shards: 1, number_of_replicas: 0, refresh_interval: '-1',
    codec: arm.codec, ...('level' in arm ? {'codec.compression_level': arm.level} : {})
  } } };
  const created = await request('/' + index, 'PUT', mapping);
  assert.equal(created.acknowledged, true);
  try {
    const started = performance.now();
    for (let i=0; i<count; i+=200) {
      const docs = Array.from({length: Math.min(200,count-i)}, (_,j)=>document(i+j,author));
      const bulk = docs.flatMap((doc,j)=>[JSON.stringify({index:{_id:'fixture-'+String(i+j).padStart(6,'0')}}),JSON.stringify(doc)]).join('\n')+'\n';
      const result = await request('/'+index+'/_bulk','POST',bulk,true);
      assert.equal(result.errors,false);
      assert.equal(result.items.length,docs.length);
    }
    const bulkMs = performance.now()-started;
    await request('/'+index+'/_refresh','POST');
    const refresh = await request('/'+index+'/_count');
    assert.equal(refresh.count,count);
    assert.equal(refresh._shards.failed,0);
    const field = author ? 'summaryText' : 'text';
    const key = author ? 'stableAuthorId' : 'stableDocId';
    const queries = ['public','日本語','publication','privacy','communautés','social','مقال','interoperabilidad'];
    const results: unknown[] = [];
    const times: number[] = [];
    for (let pass=0;pass<5;pass++) for (const query of queries) {
      const start = performance.now();
      const response = await request('/'+index+'/_search?allow_partial_search_results=false&request_cache=false','POST',{
        size: 20, track_total_hits:true, query:{match:{[field]:query}},
        sort:[{_score:'desc'},{[key]:'asc'}], _source:false
      });
      assert.equal(response.timed_out,false);
      assert.equal(response._shards.failed,0);
      if (pass===0) results.push({total:response.hits.total,ids:response.hits.hits.map((h:any)=>h._id)});
      else times.push(performance.now()-start);
    }
    if (baseline.has(type)) assert.deepEqual(results,baseline.get(type));
    else baseline.set(type,results);
    const stored = await request('/'+index+'/_doc/fixture-000012');
    assert.deepEqual(stored._source,document(12,author));
    // Compare the same settled segment layout in disposable CI only.
    const mergeStart=performance.now();
    const merge=await request('/'+index+'/_forcemerge?max_num_segments=1','POST');
    assert.equal(merge._shards.failed,0);
    const stats=await request('/'+index+'/_stats/store,docs,segments');
    assert.equal(stats._shards.failed,0);
    const primaries=stats.indices[index].primaries;
    assert.equal(primaries.docs.count,count);
    const bytes=primaries.store.size_in_bytes;
    assert(Number.isSafeInteger(bytes)&&bytes>0);
    console.log(JSON.stringify({proof:'papel-codec-cost',type,arm:arm.name,round,count,bytes,bytesPerDoc:bytes/count,
      docsPerSec:count/(bulkMs/1000),readP50Ms:percentile(times,.5),readP95Ms:percentile(times,.95),
      mergeMs:performance.now()-mergeStart,parity:true}));
  } finally {
    const deleted=await request('/'+index,'DELETE');
    assert.equal(deleted.acknowledged,true);
  }
}
assert.equal((await request('/')).version.number,'3.10.1');
for(let round=0;round<2;round++) {
  const order=round===0 ? arms : [...arms].reverse();
  for(const author of [false,true]) for(const arm of order) await run(arm,author,round);
}
