import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import sharp from '../src/processing/safeSharp';
import { corpusSha256, readVerifiedCorpusMedia } from '../scripts/offlineVisualCorpusInput';

test('shared corpus admission checks exact bytes and reported image format before review',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'papel-corpus-admission-'));
  try{
    const image=await sharp({create:{width:3,height:2,channels:3,background:'red'}}).png().toBuffer();
    const file='fixture.png',sha256=corpusSha256(image);
    await writeFile(join(dir,file),image);
    assert.deepEqual(await readVerifiedCorpusMedia(dir,{file,sha256},'image',6),image);
    await assert.rejects(readVerifiedCorpusMedia(dir,{file,sha256},'image',5));
    await assert.rejects(readVerifiedCorpusMedia(dir,{file,sha256:'0'.repeat(64)},'image',6));
    await writeFile(join(dir,'mismatch.jpg'),image);
    await assert.rejects(readVerifiedCorpusMedia(dir,{file:'mismatch.jpg',sha256},'image',6));
    await symlink(join(dir,file),join(dir,'alias.png'));
    await assert.rejects(readVerifiedCorpusMedia(dir,{file:'alias.png',sha256},'image',6));
    await assert.rejects(readVerifiedCorpusMedia(dir,{file:'../fixture.png',sha256},'image',6));
    const raw=Buffer.alloc(24,255);raw.fill(0,0,12);
    const animated=await sharp(raw,{raw:{width:2,height:4,channels:3,pageHeight:2}}).webp({loop:0,delay:[100,100]}).toBuffer();
    assert.equal((await sharp(animated).metadata()).pages,2);
    await writeFile(join(dir,'animated.webp'),animated);
    await assert.rejects(readVerifiedCorpusMedia(dir,{file:'animated.webp',sha256:corpusSha256(animated)},'image',100));
  }finally{await rm(dir,{recursive:true,force:true});}
});
test('shared video admission checks bounded MP4 header, exact digest and corpus kind without decoding',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'papel-corpus-admission-'));
  try{
    const media=Buffer.alloc(16);media.writeUInt32BE(16,0);media.write('ftyp',4,'ascii');
    const file='fixture.mp4',sha256=corpusSha256(media);
    await writeFile(join(dir,file),media);
    assert.deepEqual(await readVerifiedCorpusMedia(dir,{file,sha256},'video',6),media);
    await assert.rejects(readVerifiedCorpusMedia(dir,{file,sha256},'image',6));
    const invalid=Buffer.from(media);invalid[4]=0;
    await writeFile(join(dir,file),invalid);
    await assert.rejects(readVerifiedCorpusMedia(dir,{file,sha256:corpusSha256(invalid)},'video',6));
  }finally{await rm(dir,{recursive:true,force:true});}
});

test('preflight CLI needs no model and emits no partial evidence after a late mismatch',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'papel-corpus-preflight-'));
  try{
    const samples=[];
    // Synthetic truth flags only test admission; these are not accuracy samples.
    for(const [i,background] of ['red','blue'].entries()){
      const file='fixture'+i+'.png';
      const bytes=await sharp({create:{width:2,height:2,channels:3,background}}).png().toBuffer();
      await writeFile(join(dir,file),bytes);
      samples.push({file,sha256:corpusSha256(bytes),expected:{nsfw:Boolean(i),nsfl:Boolean(i)}});
    }
    const manifest=join(dir,'manifest.json');
    await writeFile(manifest,JSON.stringify({publicCorpus:true,independentlyAnnotated:true,samples}));
    const env={...process.env};delete env.MEDIA_LOCAL_VISUAL_REVIEW_MODEL_PATH;
    const run=()=>promisify(execFile)(process.execPath,['--import','tsx','scripts/evaluateLocalVisualReview.ts',dir,manifest,'--preflight'],{env,timeout:10_000});
    const {stdout}=await run();
    assert.match(stdout,/^VISUAL_CORPUS_PREFLIGHT=/);
    assert.equal(stdout.includes(samples[0]!.file),false);
    await writeFile(join(dir,'fixture1.png'),'changed');
    await assert.rejects(run(),(error:unknown)=>Boolean(error&&typeof error==='object'&&'stdout' in error&&error.stdout===''));
  }finally{await rm(dir,{recursive:true,force:true});}
});
