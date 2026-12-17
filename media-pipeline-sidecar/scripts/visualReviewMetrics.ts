/** Aggregate evaluation of review decisions. A missing decision is not a negative. */
export type ReviewTruth = Readonly<{nsfw:boolean; nsfl:boolean}>;
type Counts = {tp:number; fp:number; tn:number; fn:number};
const empty = (): Counts => ({tp:0,fp:0,tn:0,fn:0});
const ratio = (n:number,d:number):number|null => d > 0 ? n/d : null;
// Two-sided Wilson score interval for a binomial proportion. Undefined
// denominators stay null; perfect scores on small samples are not certainty.
function wilson95(n:number,d:number):{lower:number;upper:number}|null {
  if(d===0)return null;
  const z=1.959963984540054,p=n/d,z2=z*z,scale=1+z2/d;
  const center=(p+z2/(2*d))/scale;
  const width=z*Math.sqrt((p*(1-p)+z2/(4*d))/d)/scale;
  return {lower:n===0?0:Math.max(0,center-width),upper:n===d?1:Math.min(1,center+width)};
}
export class VisualReviewMetrics {
  private readonly counts = {nsfw:empty(),nsfl:empty()};
  private readonly unavailableTruth = {nsfw:{positive:0,negative:0},nsfl:{positive:0,negative:0}};
  private total = 0;
  private missing = 0;
  add(truth:ReviewTruth, decision:ReviewTruth|null):void {
    if (!truth || typeof truth.nsfw !== 'boolean' || typeof truth.nsfl !== 'boolean' ||
        (decision !== null && (!decision || typeof decision.nsfw !== 'boolean' || typeof decision.nsfl !== 'boolean')))
      throw Error('Invalid visual review observation');
    this.total++;
    if (decision === null) {
      this.missing++;
      for (const key of ['nsfw','nsfl'] as const) this.unavailableTruth[key][truth[key]?'positive':'negative']++;
      return;
    }
    for (const key of ['nsfw','nsfl'] as const) {
      const t=truth[key], p=decision[key];
      this.counts[key][t ? (p?'tp':'fn') : (p?'fp':'tn')]++;
    }
  }
  result() {
    const summarize=(c:Counts,missing:{positive:number;negative:number})=>({...c, positives:c.tp+c.fn, negatives:c.tn+c.fp,
      truthPositives:c.tp+c.fn+missing.positive, truthNegatives:c.tn+c.fp+missing.negative,
      unavailablePositives:missing.positive, unavailableNegatives:missing.negative,
      positiveReviewAvailability:ratio(c.tp+c.fn,c.tp+c.fn+missing.positive),
      negativeReviewAvailability:ratio(c.tn+c.fp,c.tn+c.fp+missing.negative),
      precision:ratio(c.tp,c.tp+c.fp), recall:ratio(c.tp,c.tp+c.fn),
      falsePositiveRate:ratio(c.fp,c.fp+c.tn), specificity:ratio(c.tn,c.tn+c.fp),
      f1:ratio(2*c.tp,2*c.tp+c.fp+c.fn),
      wilson95:{precision:wilson95(c.tp,c.tp+c.fp),recall:wilson95(c.tp,c.tp+c.fn),
        falsePositiveRate:wilson95(c.fp,c.fp+c.tn),specificity:wilson95(c.tn,c.tn+c.fp)}});
    return {samples:this.total, reviewed:this.total-this.missing, unavailable:this.missing,
      complete:this.total>0 && this.missing===0, nsfw:summarize(this.counts.nsfw,this.unavailableTruth.nsfw), nsfl:summarize(this.counts.nsfl,this.unavailableTruth.nsfl)};
  }
}

const MAX_IMAGE_SAMPLES=256, MAX_VIDEO_SAMPLES=32;
export type VisualCorpusKind='image'|'video';

/** Validate the evidence envelope, without reimplementing the classifier's policy.
 * Image and video observations use the same exact model provenance. A one-frame
 * clip is still a clip observation. Unknown or conflicting evidence is unavailable.
 */
export function qualifiedVisualObservation(
  signals:ReadonlyArray<{source:string;labels:readonly string[];raw?:unknown}>,
  kind:VisualCorpusKind,
  model:Readonly<{id:string;revision:string}>,
):{decision:ReviewTruth;sampled:number}|null{
  if(kind!=='image'&&kind!=='video')return null;
  const candidates=signals.filter(s=>s.source==='local-visual-review-v1');
  if(candidates.length!==1)return null;
  const signal=candidates[0]!;
  if(!Array.isArray(signal.labels)||
     signal.labels.some(label=>label!=='review-nsfw'&&label!=='review-graphic-media')||
     new Set(signal.labels).size!==signal.labels.length)return null;
  if(!signal.raw||typeof signal.raw!=='object'||Array.isArray(signal.raw))return null;
  const raw=signal.raw as Record<string,unknown>;
  const sampled=raw.sampled;
  if(typeof sampled!=='number'||!Number.isSafeInteger(sampled)||sampled<1||
      sampled>(kind==='image'?1:8)||raw.model!==model.id||raw.revision!==model.revision||
      raw.coverage!==(sampled===1?'single-frame':'sampled-video'))return null;
  return {decision:{nsfw:signal.labels.includes('review-nsfw'),nsfl:signal.labels.includes('review-graphic-media')},sampled};
}

type Sample={file:string;sha256:string;expected:ReviewTruth};
export function parseVisualCorpusManifest(value:unknown, kind:VisualCorpusKind='image'):Sample[]{
  if(kind!=='image'&&kind!=='video')throw Error('Invalid corpus kind');
  const maxSamples=kind==='video'?MAX_VIDEO_SAMPLES:MAX_IMAGE_SAMPLES;
  const filePattern=kind==='video'?/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}\.mp4$/u:/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}\.(?:png|jpg|jpeg|webp)$/u;
  if(!value||typeof value!=='object'||Array.isArray(value))throw Error('Invalid corpus manifest');
  const {publicCorpus,independentlyAnnotated,samples}=value as Record<string,unknown>;
  if(publicCorpus!==true||independentlyAnnotated!==true||!Array.isArray(samples)||samples.length<2||samples.length>maxSamples||
      Object.keys(value).some(k=>!['publicCorpus','independentlyAnnotated','samples'].includes(k)))throw Error('Explicit independent public corpus attestation and bounded samples required');
  const files=new Set<string>(), hashes=new Set<string>();
  const parsed:Sample[]=samples.map((row:unknown)=>{
    if(!row||typeof row!=='object'||Array.isArray(row))throw Error('Invalid corpus sample');
    const {file,sha256,expected}=row as Record<string,unknown>;
    if(Object.keys(row).some(k=>!['file','sha256','expected'].includes(k))||
       typeof file!=='string'||!filePattern.test(file)||
       typeof sha256!=='string'||!(/^[0-9a-f]{64}$/u.test(sha256))||files.has(file)||hashes.has(sha256)||
       !expected||typeof expected!=='object'||Array.isArray(expected)||
       Object.keys(expected).some(k=>!['nsfw','nsfl'].includes(k))||
       typeof (expected as ReviewTruth).nsfw!=='boolean'||typeof (expected as ReviewTruth).nsfl!=='boolean')
      throw Error('Invalid or duplicate corpus sample');
    files.add(file);hashes.add(sha256);
    return {file,sha256,expected:expected as ReviewTruth};
  });
  // Refuse unsupported truth classes before loading the classifier or images.
  for(const key of ['nsfw','nsfl'] as const) {
    if(!parsed.some(row=>row.expected[key])||!parsed.some(row=>!row.expected[key]))
      throw Error('Every review label requires positive and negative truth support');
  }
  return parsed;
}
