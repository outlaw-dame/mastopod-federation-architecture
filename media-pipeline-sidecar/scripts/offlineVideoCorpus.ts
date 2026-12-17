import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const MAX_VIDEO_CORPUS_BYTES=32*1024*1024;

/**
 * The evaluator checks the input digest before invoking this function.
 * Give the existing local review path a private copy of exactly those
 * bytes, not a mutable corpus path. This is a bounded MP4 preflight,
 * not a full container validator or an arbitrary media decoder.
 */
export function validateBoundedMp4(bytes:Buffer):void{
  if(bytes.length<16||bytes.length>MAX_VIDEO_CORPUS_BYTES||
      !bytes.subarray(4,8).equals(Buffer.from('ftyp'))||bytes.readUInt32BE(0)<16||bytes.readUInt32BE(0)>bytes.length)
    throw Error('Unsupported bounded MP4 corpus input');
}

export async function withPrivateMp4Copy<T>(bytes:Buffer,review:(path:string)=>Promise<T>):Promise<T>{
  validateBoundedMp4(bytes);
  const dir=await mkdtemp(join(tmpdir(),'papel-visual-corpus-'));
  try{
    const path=join(dir,'verified.mp4');
    await writeFile(path,bytes,{mode:0o600,flag:'wx'});
    return await review(path);
  }finally{
    await rm(dir,{recursive:true,force:true});
  }
}
