/** Aggregate evaluation of review decisions. A missing decision is not a negative. */
export type ReviewTruth = Readonly<{nsfw:boolean; nsfl:boolean}>;
type Counts = {tp:number; fp:number; tn:number; fn:number};
const empty = (): Counts => ({tp:0,fp:0,tn:0,fn:0});
const ratio = (n:number,d:number):number|null => d > 0 ? n/d : null;
export class VisualReviewMetrics {
  private readonly counts = {nsfw:empty(),nsfl:empty()};
  private total = 0;
  private missing = 0;
  add(truth:ReviewTruth, decision:ReviewTruth|null):void {
    if (!truth || typeof truth.nsfw !== 'boolean' || typeof truth.nsfl !== 'boolean' ||
        (decision !== null && (!decision || typeof decision.nsfw !== 'boolean' || typeof decision.nsfl !== 'boolean')))
      throw Error('Invalid visual review observation');
    this.total++;
    if (decision === null) { this.missing++; return; }
    for (const key of ['nsfw','nsfl'] as const) {
      const t=truth[key], p=decision[key];
      this.counts[key][t ? (p?'tp':'fn') : (p?'fp':'tn')]++;
    }
  }
  result() {
    const summarize=(c:Counts)=>({...c, positives:c.tp+c.fn, negatives:c.tn+c.fp,
      precision:ratio(c.tp,c.tp+c.fp), recall:ratio(c.tp,c.tp+c.fn),
      falsePositiveRate:ratio(c.fp,c.fp+c.tn), specificity:ratio(c.tn,c.tn+c.fp),
      f1:ratio(2*c.tp,2*c.tp+c.fp+c.fn)});
    return {samples:this.total, reviewed:this.total-this.missing, unavailable:this.missing,
      complete:this.total>0 && this.missing===0, nsfw:summarize(this.counts.nsfw), nsfl:summarize(this.counts.nsfl)};
  }
}

const MAX_SAMPLES=256;
type Sample={file:string;sha256:string;expected:ReviewTruth};
export function parseVisualCorpusManifest(value:unknown):Sample[]{
  if(!value||typeof value!=='object'||Array.isArray(value))throw Error('Invalid corpus manifest');
  const {publicCorpus,samples}=value as Record<string,unknown>;
  if(publicCorpus!==true||!Array.isArray(samples)||samples.length<1||samples.length>MAX_SAMPLES||
      Object.keys(value).some(k=>!['publicCorpus','samples'].includes(k)))throw Error('Explicit public corpus attestation and bounded samples required');
  const files=new Set<string>(), hashes=new Set<string>();
  return samples.map((row:unknown)=>{
    if(!row||typeof row!=='object'||Array.isArray(row))throw Error('Invalid corpus sample');
    const {file,sha256,expected}=row as Record<string,unknown>;
    if(Object.keys(row).some(k=>!['file','sha256','expected'].includes(k))||
       typeof file!=='string'||!(/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}\.(?:png|jpg|jpeg|webp)$/u.test(file))||
       typeof sha256!=='string'||!(/^[0-9a-f]{64}$/u.test(sha256))||files.has(file)||hashes.has(sha256)||
       !expected||typeof expected!=='object'||Array.isArray(expected)||
       Object.keys(expected).some(k=>!['nsfw','nsfl'].includes(k))||
       typeof (expected as ReviewTruth).nsfw!=='boolean'||typeof (expected as ReviewTruth).nsfl!=='boolean')
      throw Error('Invalid or duplicate corpus sample');
    files.add(file);hashes.add(sha256);
    return {file,sha256,expected:expected as ReviewTruth};
  });
}
