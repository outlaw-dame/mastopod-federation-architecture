import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { withPrivateMp4Copy } from '../scripts/offlineVideoCorpus';
import { VisualReviewMetrics, parseVisualCorpusManifest } from '../scripts/visualReviewMetrics';
test('aggregates multi-label decisions independently',()=>{
  const m=new VisualReviewMetrics();
  m.add({nsfw:true,nsfl:false},{nsfw:true,nsfl:true});
  m.add({nsfw:true,nsfl:true},{nsfw:false,nsfl:true});
  m.add({nsfw:false,nsfl:true},{nsfw:true,nsfl:false});
  m.add({nsfw:false,nsfl:false},{nsfw:false,nsfl:false});
  const r=m.result();
  assert.equal(r.complete,true);
  assert.equal(r.samples,4);
  for(const c of [r.nsfw,r.nsfl]){
    assert.deepEqual([c.tp,c.fp,c.tn,c.fn],[1,1,1,1]);
    assert.deepEqual([c.precision,c.recall,c.falsePositiveRate,c.f1],[.5,.5,.5,.5]);
  }
});
test('unavailable review does not become a negative prediction',()=>{
  const m=new VisualReviewMetrics();
  assert.equal(m.result().complete,false);
  m.add({nsfw:true,nsfl:false},null);
  const r=m.result();
  assert.equal(r.complete,false);
  assert.equal(r.unavailable,1);
  assert.equal(r.nsfw.fn,0);
  assert.equal(r.nsfw.recall,null);
  assert.equal(r.nsfl.falsePositiveRate,null);
});
test('requires independent public corpus, both truth classes and unique digests and identities',()=>{
  const sample={file:'fixture.png',sha256:'a'.repeat(64),expected:{nsfw:false,nsfl:false}};
  const positive={file:'positive.png',sha256:'b'.repeat(64),expected:{nsfw:true,nsfl:true}};
  const manifest={publicCorpus:true,independentlyAnnotated:true,samples:[sample,positive]};
  assert.deepEqual(parseVisualCorpusManifest(manifest),[sample,positive]);
  assert.throws(()=>parseVisualCorpusManifest({...manifest,publicCorpus:false}));
  assert.throws(()=>parseVisualCorpusManifest({...manifest,independentlyAnnotated:false}));
  assert.throws(()=>parseVisualCorpusManifest({publicCorpus:true,samples:[sample,positive]}));
  assert.throws(()=>parseVisualCorpusManifest({...manifest,samples:[sample]}));
  assert.throws(()=>parseVisualCorpusManifest({...manifest,samples:[sample,{...positive,expected:{nsfw:true,nsfl:false}}]}));
  assert.throws(()=>parseVisualCorpusManifest({...manifest,samples:[sample,positive,{...sample,file:'other.png'}]}));
  assert.throws(()=>parseVisualCorpusManifest({...manifest,samples:[sample,positive,{...sample,sha256:'c'.repeat(64)}]}));
  assert.throws(()=>parseVisualCorpusManifest({...manifest,samples:[sample,{...positive,expected:{nsfw:true}}]}));
});
test('perfect small samples retain broad confidence bounds',()=>{
  const m=new VisualReviewMetrics();
  m.add({nsfw:true,nsfl:false},{nsfw:true,nsfl:false});
  let r=m.result();
  assert.equal(r.nsfw.recall,1);
  assert.ok(Math.abs(r.nsfw.wilson95.recall!.lower-0.2065493)<1e-6);
  assert.equal(r.nsfw.wilson95.recall!.upper,1);
  assert.equal(r.nsfl.wilson95.falsePositiveRate!.lower,0);
  assert.ok(Math.abs(r.nsfl.wilson95.falsePositiveRate!.upper-0.7934507)<1e-6);
  assert.equal(r.nsfl.wilson95.recall,null);
  for(let i=1;i<100;i++) m.add({nsfw:true,nsfl:false},{nsfw:true,nsfl:false});
  r=m.result();
  assert.ok(r.nsfw.wilson95.recall!.lower>0.96);
  assert.ok(r.nsfl.wilson95.falsePositiveRate!.upper<0.04);
});
test('reports all truth support and missingness independently of reviewed denominators',()=>{
  const m=new VisualReviewMetrics();
  m.add({nsfw:true,nsfl:false},null);
  m.add({nsfw:false,nsfl:true},null);
  m.add({nsfw:true,nsfl:false},{nsfw:true,nsfl:false});
  const r=m.result();
  assert.equal(r.complete,false);
  assert.deepEqual([r.nsfw.truthPositives,r.nsfw.truthNegatives,r.nsfw.unavailablePositives,r.nsfw.unavailableNegatives],[2,1,1,1]);
  assert.deepEqual([r.nsfl.truthPositives,r.nsfl.truthNegatives,r.nsfl.unavailablePositives,r.nsfl.unavailableNegatives],[1,2,1,1]);
  assert.equal(r.nsfw.positives,1);
  assert.equal(r.nsfw.negatives,0);
  assert.equal(r.nsfw.wilson95.falsePositiveRate,null);
});

test('accepts only bounded separately annotated video manifests in video mode',()=>{
  const neg={file:'negative.mp4',sha256:'a'.repeat(64),expected:{nsfw:false,nsfl:false}};
  const pos={file:'positive.mp4',sha256:'b'.repeat(64),expected:{nsfw:true,nsfl:true}};
  const manifest={publicCorpus:true,independentlyAnnotated:true,samples:[neg,pos]};
  assert.deepEqual(parseVisualCorpusManifest(manifest,'video'),[neg,pos]);
  assert.throws(()=>parseVisualCorpusManifest(manifest));
  assert.throws(()=>parseVisualCorpusManifest({...manifest,samples:[neg,{...pos,file:'positive.png'}]},'video'));
  const many=Array.from({length:33},(_,i)=>({...i%2===0?neg:pos,file:'clip'+i+'.mp4',sha256:i.toString(16).padStart(64,'0')}));
  assert.throws(()=>parseVisualCorpusManifest({...manifest,samples:many},'video'));
});
test('private MP4 copy is exact, restricted and removed after success or rejection',async()=>{
  // Header only: synthetic file-admission test, not video-decode evidence.
  const bytes=Buffer.alloc(16);
  bytes.writeUInt32BE(16,0);bytes.write('ftyp',4,'ascii');
  let path='';
  assert.equal(await withPrivateMp4Copy(bytes,async p=>{
    path=p;
    assert.deepEqual(await readFile(p),bytes);
    assert.equal((await stat(p)).mode&0o777,0o600);
    return 'ok';
  }),'ok');
  await assert.rejects(stat(dirname(path)),{code:'ENOENT'});
  await assert.rejects(withPrivateMp4Copy(bytes,async p=>{path=p;throw Error('fixture failure');}),/fixture failure/);
  await assert.rejects(stat(dirname(path)),{code:'ENOENT'});
  const invalid=Buffer.from(bytes);invalid[4]=0xe6;
  await assert.rejects(withPrivateMp4Copy(invalid,async()=>assert.fail('invalid input reached reviewer')));
});
