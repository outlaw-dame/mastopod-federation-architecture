import { isAbsolute } from 'node:path';
import { config } from '../src/config/config';
import { VisualReviewMetrics, parseVisualCorpusManifest, qualifiedVisualObservation } from './visualReviewMetrics';
import { withPrivateMp4Copy } from './offlineVideoCorpus';
import { MAX_VISUAL_MANIFEST_BYTES, corpusSha256, readBoundedCorpusFile, readVerifiedCorpusMedia } from './offlineVisualCorpusInput';

async function main(){
  const [root,manifest,...options]=process.argv.slice(2);
  const kind=options.includes('--video')?'video':'image';
  const preflight=options.includes('--preflight');
  if(new Set(options).size!==options.length||options.some(option=>option!=='--video'&&option!=='--preflight')||
      !root||!manifest||!isAbsolute(root)||!isAbsolute(manifest)||(!preflight&&!process.env.MEDIA_LOCAL_VISUAL_REVIEW_MODEL_PATH))
    throw Error('Absolute corpus directory and manifest required; evaluation also requires a qualified local model');
  const bytes=await readBoundedCorpusFile(manifest,MAX_VISUAL_MANIFEST_BYTES);
  const samples=parseVisualCorpusManifest(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)),kind);
  const metrics=new VisualReviewMetrics();
  const started=performance.now();
  let reviewedVideoFrames=0, verifiedBytes=0;
  // Model-free admission uses the same digest and media checks as evaluation.
  const reviewer=preflight?undefined:await import('../src/processing/localVisualReview');
  for(const row of samples){
    const media=await readVerifiedCorpusMedia(root,row,kind,config.imageMaxInputPixels);
    verifiedBytes+=media.length;
    if(!reviewer)continue;
    const result=kind==='video'?await withPrivateMp4Copy(media,path=>reviewer.reviewPublicVideo(path,'public')):await reviewer.reviewPublicImage(media,'public');
    const observation=qualifiedVisualObservation(result,kind,reviewer.VISUAL_MODEL);
    if(!observation){metrics.add(row.expected,null);continue;}
    if(kind==='video')reviewedVideoFrames+=observation.sampled;
    metrics.add(row.expected,observation.decision);
  }
  if(!reviewer){
    console.log('VISUAL_CORPUS_PREFLIGHT='+JSON.stringify({kind,manifestSha256:corpusSha256(bytes),
      samples:samples.length,verifiedBytes,scope:'bounded local admission only; no classification or accuracy claim'}));
    return;
  }
  const result=metrics.result();
  console.log('VISUAL_CORPUS_EVIDENCE='+JSON.stringify({model:reviewer.VISUAL_MODEL,manifestSha256:corpusSha256(bytes),
    kind, scope:kind==='video'?'operator-attested independently annotated public sampled-video corpus; clip-level truth; no whole-video safety claim':
      'operator-attested independently annotated public image corpus; existing review policy; no video or whole-population claim',
    ...(kind==='video'?{reviewedVideoFrames,maximumFramesPerClip:8}:{}),elapsedMs:performance.now()-started,...result}));
  if(!result.complete||!result.nsfw.positives||!result.nsfw.negatives||!result.nsfl.positives||!result.nsfl.negatives)
    throw Error('Incomplete or unsupported evaluation: both classes require positive and negative reviewed samples');
}
main().catch(()=>{console.error('Visual review evaluation failed; no file identities or sample results emitted');process.exitCode=1;});
