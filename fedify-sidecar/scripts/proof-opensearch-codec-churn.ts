import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { createHash } from 'node:crypto';
import { PublicContentMapping } from '../src/search/mappings/PublicContentMapping.js';
import { PublicAuthorMapping } from '../src/search/mappings/PublicAuthorMapping.js';

if (process.env.CI !== 'true' || process.env.PAPEL_CHURN_PROOF !== 'confirmed') {
  throw new Error('Disposable CI only');
}
const origin = 'http://127.0.0.1:19203';
const timestamp = '2026-12-13T00:00:00.000Z';
const topics = ['federation','community','gardening','software','music','travel','science','design','education','history','photography','literature','sports','climate','art','language'];
const phrases = [
  'A discussion about public communities and open standards.',
  '日本語の投稿と分散型ネットワークについての議論。',
  'Une discussion publique sur les communautés et la recherche.',
  'Una conversación sobre la privacidad y la interoperabilidad.',
  'مناقشة عامة حول البحث والشبكات الاجتماعية.',
  'A community conversation about accessibility and design. 🌱',
];
const arms = ['default', 'zstd'] as const;
type Codec = typeof arms[number];
type Kind = 'content' | 'author';
type Doc = Record<string, unknown>;
const batchSize = 200;
const counts = {content: 30000, author: 6000};
function id(i: number) { return 'fixture-' + String(i).padStart(7,'0'); }
function hash(i: number, salt: number) { return createHash('sha256').update(i+':'+salt).digest('hex'); }
function doc(i: number, kind: Kind, revision = 0): Doc {
  const h=hash(i,revision), topic=topics[parseInt(h.slice(0,2),16)%topics.length]!;
  const phrase=phrases[parseInt(h.slice(2,4),16)%phrases.length]!;
  const key=id(i);
  if(kind==='author') return {stableAuthorId:key, canonicalAccountId:key, displayName:'Author '+i, summaryText:phrase+' '+topic+' '+h.slice(0,12), searchConsentPublic:true, updatedAt:timestamp};
  const long=i%17===0;
  const text=phrase+' '+topic+' '+h.slice(0,16)+(long?' '+Array.from({length:12+(i%17)},(_,j)=>phrases[j%phrases.length]+' '+topics[(i+j)%topics.length]+' '+hash(i,j+revision).slice(0,12)).join(' '):'');
  return {stableDocId:key,text,textRaw:text,author:{canonicalId:'author-'+(i%1800)},isDeleted:false,
    createdAt:timestamp,indexedAt:timestamp,tags:[topic,'public'],protocolPresence:[i%2===0?'ap':'at'],
    ...(long?{contentKind:'article',title:'Article '+i,summary:phrase}:{}),
    ...(i%7===0?{hasMedia:true,mediaCount:1,mediaItems:[{url:'https://media.example.test/'+h+'.webp',type:'image/webp'}]}:{})};
}
async function req(path:string,method='GET',body?:unknown,ndjson=false):Promise<any>{
  const r=await fetch(origin+path,{method,signal:AbortSignal.timeout(60000),...(body===undefined?{}:{headers:{'content-type':ndjson?'application/x-ndjson':'application/json'},body:ndjson?String(body):JSON.stringify(body)})});
  if(!r.ok)throw Error(method+' '+path+' status '+r.status+': '+(await r.text()).slice(0,300));
  return r.json();
}
async function bulk(index:string,changes:Array<{i:number,value?:Doc}>) {
  const lines=changes.flatMap(c=>c.value===undefined?[JSON.stringify({delete:{_id:id(c.i)}})]:[JSON.stringify({index:{_id:id(c.i)}}),JSON.stringify(c.value)]);
  const r=await req('/'+index+'/_bulk','POST',lines.join('\n')+'\n',true);
  assert.equal(r.errors,false);
  assert.equal(r.items.length,changes.length);
}
async function search(index:string,kind:Kind,query:string,scoreSort:boolean) {
  const field=kind==='content'?'text':'summaryText';
  const key=kind==='content'?'stableDocId':'stableAuthorId';
  const t=performance.now();
  const r=await req('/'+index+'/_search?allow_partial_search_results=false&request_cache=false','POST',{
    size:30,track_total_hits:true,query:{match:{[field]:query}},sort:scoreSort?[{_score:'desc'},{[key]:'asc'}]:[{[key]:'asc'}],_source:false});
  assert.equal(r.timed_out,false);assert.equal(r._shards.failed,0);
  return {ms:performance.now()-t,total:r.hits.total,ids:r.hits.hits.map((x:any)=>x._id)};
}
function quantile(xs:number[],p:number){const s=[...xs].sort((a,b)=>a-b);return s[Math.max(0,Math.ceil(s.length*p)-1)]!;}
const parity=new Map<string,unknown>();
async function run(kind:Kind,codec:Codec,round:number){
  const index='papel-churn-ci-'+kind+'-'+codec+'-'+round;
  const mapping=kind==='content'?PublicContentMapping:PublicAuthorMapping;
  const count=counts[kind];
  const result=await req('/'+index,'PUT',{...mapping,settings:{...mapping.settings,index:{...mapping.settings.index,
    number_of_shards:1,number_of_replicas:0,refresh_interval:'1s',codec,...(codec==='zstd'?{'codec.compression_level':1}:{})}}});
  assert.equal(result.acknowledged,true);
  const expected=new Map<number,Doc>();
  const latencies:number[]=[];
  const start=performance.now();
  let cpuBefore:number|undefined;
  const statsBefore=await req('/_nodes/stats/process');
  cpuBefore=Object.values(statsBefore.nodes as Record<string,any>).reduce((s,n)=>s+Number(n.process.cpu.total_in_millis),0);
  try {
    for(let i=0;i<count;i+=batchSize){
      const changes=Array.from({length:Math.min(batchSize,count-i)},(_,j)=>({i:i+j,value:doc(i+j,kind)}));
      await bulk(index,changes);for(const c of changes)expected.set(c.i,c.value);
    }
    await req('/'+index+'/_refresh','POST');
    for(let cycle=1;cycle<=3;cycle++){
      // Deterministic nonoverlapping deletions and replacements; searches
      // overlap the batch write, not an offline-only force-merge benchmark.
      for(let j=0;j<count;j+=batchSize*10){
        const changes:Array<{i:number,value?:Doc}>=[];
        for(let k=j;k<Math.min(count,j+batchSize);k++){
          if(!expected.has(k))continue;
          if((k+cycle)%19===0){changes.push({i:k});expected.delete(k);}
          else {const value=doc(k,kind,cycle);changes.push({i:k,value});expected.set(k,value);}
        }
        if(!changes.length)continue;
        const [,read]=await Promise.all([bulk(index,changes),search(index,kind,topics[(j+cycle)%topics.length]!,true)]);
        latencies.push(read.ms);
      }
      await req('/'+index+'/_refresh','POST');
    }
    const elapsed=performance.now()-start;
    const current=await req('/'+index+'/_count');
    assert.equal(current._shards.failed,0);assert.equal(current.count,expected.size);
    // Verify every final source document, including absence of removed IDs.
    for(let i=0;i<count;i+=batchSize){
      const ids=Array.from({length:Math.min(batchSize,count-i)},(_,j)=>id(i+j));
      const result=await req('/'+index+'/_mget','POST',{ids});
      assert.equal(result.docs.length,ids.length);
      for(let j=0;j<ids.length;j++){const d=result.docs[j],value=expected.get(i+j);assert.equal(d._id,ids[j]);assert.equal(d.found,value!==undefined);if(value!==undefined)assert.deepEqual(d._source,value);}
    }
    const stable=[];
    for(const q of [...topics,'日本語','مناقشة','communautés']){
      const r=await search(index,kind,q,false);stable.push({total:r.total,ids:r.ids});
    }
    if(parity.has(kind))assert.deepEqual(stable,parity.get(kind));else parity.set(kind,stable);
    const stats=await req('/'+index+'/_stats/store,docs,segments,translog');
    assert.equal(stats._shards.failed,0);
    const p=stats.indices[index].primaries;
    const nodes=await req('/_nodes/stats/process,jvm');
    const cpuAfter=Object.values(nodes.nodes as Record<string,any>).reduce((s,n)=>s+Number(n.process.cpu.total_in_millis),0);
    assert(Number.isSafeInteger(p.store.size_in_bytes)&&p.store.size_in_bytes>0);
    console.log(JSON.stringify({proof:'papel-codec-churn',kind,codec,round,initial:count,retained:expected.size,bytes:p.store.size_in_bytes,
      bytesPerRetainedDoc:p.store.size_in_bytes/expected.size,deletedSegmentsDocs:p.docs.deleted,translogBytes:p.translog.size_in_bytes,segments:p.segments.count,
      elapsedMs:elapsed,mixedReadP95Ms:quantile(latencies,.95),mixedReadP99Ms:quantile(latencies,.99),readSamples:latencies.length,
      processCpuMs:cpuAfter-cpuBefore,sourceAndStableQueryParity:true}));
  }finally{assert.equal((await req('/'+index,'DELETE')).acknowledged,true);}
}
assert.equal((await req('/')).version.number,'3.10.1');
for(let round=0;round<2;round++)for(const kind of ['content','author'] as const)for(const codec of round===0?arms:[...arms].reverse())await run(kind,codec,round);
