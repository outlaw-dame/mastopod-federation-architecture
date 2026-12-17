import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { reviewPublicImage, reviewPublicVideo, VISUAL_MODEL } from '../src/processing/localVisualReview';
import { VisualReviewMetrics, parseVisualCorpusManifest } from './visualReviewMetrics';
import { MAX_VIDEO_CORPUS_BYTES, withPrivateMp4Copy } from './offlineVideoCorpus';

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
  const [root,manifest,option]=process.argv.slice(2);
  const kind=option==='--video'?'video':'image';
  if((process.argv.length!==4&&!(process.argv.length===5&&kind==='video'))||!root||!manifest||!isAbsolute(root)||!isAbsolute(manifest)||!process.env.MEDIA_LOCAL_VISUAL_REVIEW_MODEL_PATH)
    throw Error('Absolute corpus directory, manifest and qualified local model required');
  const bytes=await readBounded(manifest,MAX_MANIFEST_BYTES);
  const samples=parseVisualCorpusManifest(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)),kind);
  const metrics=new VisualReviewMetrics();
  const started=performance.now();
  let reviewedVideoFrames=0;
  for(const row of samples){
    const media=await readBounded(join(root,row.file),kind==='video'?MAX_VIDEO_CORPUS_BYTES:MAX_IMAGE_BYTES);
    if(sha(media)!==row.sha256)throw Error('Corpus media digest mismatch');
    const result=kind==='video'?await withPrivateMp4Copy(media,path=>reviewPublicVideo(path,'public')):await reviewPublicImage(media,'public');
    const signal=result.find(x=>x.source==='local-visual-review-v1');
    if(!signal||signal.labels.includes('review-unavailable')) {
      metrics.add(row.expected,null);continue;
    }
    if(kind==='video'){
      const raw=signal.raw as {sampled?:unknown;model?:unknown;revision?:unknown}|undefined;
      if(typeof raw?.sampled!=='number'||!Number.isSafeInteger(raw.sampled)||raw.sampled<1||raw.sampled>8||
          raw.model!==VISUAL_MODEL.id||raw.revision!==VISUAL_MODEL.revision){metrics.add(row.expected,null);continue;}
      reviewedVideoFrames+=raw.sampled;
    }
    metrics.add(row.expected,{nsfw:signal.labels.includes('review-nsfw'),nsfl:signal.labels.includes('review-graphic-media')});
  }
  const result=metrics.result();
  console.log('VISUAL_CORPUS_EVIDENCE='+JSON.stringify({model:VISUAL_MODEL,manifestSha256:sha(bytes),
    kind, scope:kind==='video'?'operator-attested independently annotated public sampled-video corpus; clip-level truth; no whole-video safety claim':
      'operator-attested independently annotated public image corpus; existing review policy; no video or whole-population claim',
    ...(kind==='video'?{reviewedVideoFrames,maximumFramesPerClip:8}:{}),elapsedMs:performance.now()-started,...result}));
  if(!result.complete||!result.nsfw.positives||!result.nsfw.negatives||!result.nsfl.positives||!result.nsfl.negatives)
    throw Error('Incomplete or unsupported evaluation: both classes require positive and negative reviewed samples');
}
main().catch(()=>{console.error('Visual review evaluation failed; no file identities or sample results emitted');process.exitCode=1;});
