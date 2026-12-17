import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { reviewPublicImage, VISUAL_MODEL } from '../src/processing/localVisualReview';
import { VisualReviewMetrics, parseVisualCorpusManifest } from './visualReviewMetrics';

const MAX_IMAGE_BYTES=8*1024*1024, MAX_MANIFEST_BYTES=128*1024;
const sha=(b:Uint8Array)=>createHash('sha256').update(b).digest('hex');
async function readBounded(path:string,max:number):Promise<Buffer>{
  const fd=await open(path,constants.O_RDONLY|constants.O_NONBLOCK|constants.O_NOFOLLOW);
  try{
    const st=await fd.stat();
    if(!st.isFile()||st.size<1||st.size>max)throw Error('Corpus file outside regular-file byte bound');
    const b=Buffer.alloc(st.size+1);
    let n=0;
    while(n<b.length){const {bytesRead}=await fd.read(b,n,b.length-n,n);if(!bytesRead)break;n+=bytesRead;}
    if(n!==st.size)throw Error('Corpus file changed during read');
    return b.subarray(0,n);
  }finally{await fd.close();}
}
async function main(){
  const [root,manifest]=process.argv.slice(2);
  if(process.argv.length!==4||!root||!manifest||!isAbsolute(root)||!isAbsolute(manifest)||!process.env.MEDIA_LOCAL_VISUAL_REVIEW_MODEL_PATH)
    throw Error('Absolute corpus directory, manifest and qualified local model required');
  const bytes=await readBounded(manifest,MAX_MANIFEST_BYTES);
  const samples=parseVisualCorpusManifest(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)));
  const metrics=new VisualReviewMetrics();
  const started=performance.now();
  for(const row of samples){
    const image=await readBounded(join(root,row.file),MAX_IMAGE_BYTES);
    if(sha(image)!==row.sha256)throw Error('Corpus image digest mismatch');
    const result=await reviewPublicImage(image,'public');
    const signal=result.find(x=>x.source==='local-visual-review-v1');
    if(!signal||signal.labels.includes('review-unavailable')) {
      metrics.add(row.expected,null);continue;
    }
    metrics.add(row.expected,{nsfw:signal.labels.includes('review-nsfw'),nsfl:signal.labels.includes('review-graphic-media')});
  }
  const result=metrics.result();
  console.log('VISUAL_CORPUS_EVIDENCE='+JSON.stringify({model:VISUAL_MODEL,manifestSha256:sha(bytes),
    scope:'operator-attested independently annotated public image corpus; existing review policy; no video or whole-population claim',
    elapsedMs:performance.now()-started,...result}));
  if(!result.complete||!result.nsfw.positives||!result.nsfw.negatives||!result.nsfl.positives||!result.nsfl.negatives)
    throw Error('Incomplete or unsupported evaluation: both classes require positive and negative reviewed samples');
}
main().catch(()=>{console.error('Visual review evaluation failed; no file identities or sample results emitted');process.exitCode=1;});
