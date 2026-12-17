import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { extname, isAbsolute, join } from 'node:path';
import sharp from '../src/processing/safeSharp';
import { MAX_VIDEO_CORPUS_BYTES, validateBoundedMp4 } from './offlineVideoCorpus';
import type { VisualCorpusKind } from './visualReviewMetrics';

const MAX_IMAGE_BYTES=8*1024*1024;
export const MAX_VISUAL_MANIFEST_BYTES=128*1024;
export const corpusSha256=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex');

export async function readBoundedCorpusFile(path:string,max:number):Promise<Buffer>{
  if(!isAbsolute(path))throw Error('Absolute corpus file path required');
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

/** Shared admission for an operator-owned offline corpus. Metadata checks
 * are not full decoding or proof that the original is nonanimated.
 */
export async function readVerifiedCorpusMedia(root:string,row:Readonly<{file:string;sha256:string}>,
  kind:VisualCorpusKind,maxImagePixels:number):Promise<Buffer>{
  if(!isAbsolute(root)||!(/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}\.(?:png|jpg|jpeg|webp|mp4)$/u.test(row.file))||
      !(/^[0-9a-f]{64}$/u.test(row.sha256))||(kind!=='image'&&kind!=='video'))
    throw Error('Invalid corpus media input');
  const suffix=extname(row.file);
  if((kind==='video')!==(suffix==='.mp4'))throw Error('Corpus media kind mismatch');
  const media=await readBoundedCorpusFile(join(root,row.file),kind==='video'?MAX_VIDEO_CORPUS_BYTES:MAX_IMAGE_BYTES);
  if(corpusSha256(media)!==row.sha256)throw Error('Corpus media digest mismatch');
  if(kind==='video')validateBoundedMp4(media);
  else{
    if(!Number.isSafeInteger(maxImagePixels)||maxImagePixels<1)throw Error('Invalid image pixel bound');
    const expected=suffix==='.jpg'||suffix==='.jpeg'?'jpeg':suffix.slice(1);
    const {format,width,height,pages}=await sharp(media,{limitInputPixels:maxImagePixels}).metadata();
    if(format!==expected||(pages!==undefined&&pages!==1)||
        typeof width!=='number'||typeof height!=='number'||!Number.isSafeInteger(width)||!Number.isSafeInteger(height)||width<1||height<1||
        width>Math.floor(maxImagePixels/height))
      throw Error('Unsupported image corpus metadata');
  }
  return media;
}
