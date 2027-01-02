// Inactive, independent test oracle only. Uses the incumbent sidecar's pinned
// canonicalize + multiformats dependency, not its admission or proof methods.
import { createPublicKey, createHash, verify } from 'node:crypto';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { lookup } from 'node:dns/promises';
import canonicalize from 'canonicalize';
import { base58btc } from 'multiformats/bases/base58';
let phase='manifest-input';
process.on('uncaughtException',(error)=>{
  // Assertions can include raw profile content in Error.message; print only
  // the controlled phase and local fixture source location, never actual/expected.
  const line=String(error?.stack??'').match(/VerifyNativeAuthority\.mjs:(\d+:\d+)/)?.[1]??'unknown';
  console.error(`native authority failure phase=${phase} class=${error?.name??'Error'} fixtureLine=${line}`);
  process.exit(1);
});
const ORIGIN = 'https://forte-managed.test';
const AS = 'https://www.w3.org/ns/activitystreams';
const PUBLIC = `${AS}#Public`;
const same = (a,b) => canonicalize(a) === canonicalize(b);
const list = x => Array.isArray(x) ? x : x == null ? [] : [x];
const digest = x => createHash('sha256').update(canonicalize(x)).digest();
const ref = x => typeof x==='string'?x:x?.id;
function publicKey(did) {
  assert.match(did,/^did:key:z[1-9A-HJ-NP-Za-km-z]+$/);
  const value=did.slice(8), bytes=Buffer.from(base58btc.decode(value));
  assert.equal(base58btc.encode(bytes),value);
  assert.equal(bytes.length,34); assert.deepEqual([...bytes.subarray(0,2)],[0xed,0x01]);
  return createPublicKey({key:Buffer.concat([Buffer.from('302a300506032b6570032100','hex'),bytes.subarray(2)]),format:'der',type:'spki'});
}
function singleProof(doc,did,context) {
  const proofs=list(doc.proof); assert.equal(proofs.length,1);
  const p=proofs[0]; assert.equal(p.type,'DataIntegrityProof'); assert.equal(p.cryptosuite,'eddsa-jcs-2022');
  assert.equal(p.proofPurpose,'assertionMethod'); assert.equal(p.verificationMethod,did);
  assert.ok(Number.isFinite(Date.parse(p.created))); assert.ok(Date.parse(p.created)<=Date.now()+5*60_000);
  // The c390 embedded raw statement has no @context; actor/activity do. No mutation.
  if(context===undefined){assert.equal(doc['@context'],undefined);assert.equal(p['@context'],undefined);}
  else {assert.ok(same(doc['@context'],context));assert.ok(same(p['@context'],context));}
  assert.equal(doc.signature,undefined); const {proof,...unsecured}=doc;
  const {proofValue,...options}=p; const sig=base58btc.decode(proofValue);
  assert.equal(sig.length,64);assert.equal(base58btc.encode(sig),proofValue);
  assert.ok(verify(null,Buffer.concat([digest(options),digest(unsecured)]),publicKey(did),sig),'raw native proof invalid');
}
function actorAuthority(actor, expectedActor, did, context) {
  assert.equal(expectedActor,`${ORIGIN}/.well-known/apgateway/${did}/actor`);
  assert.equal(actor.id,expectedActor); assert.equal(actor.type,'Person'); publicKey(did);
  singleProof(actor,did,context);
  const matches=list(actor.assertionMethod).filter(x=>x?.id===`${expectedActor}#ed25519multikey` || x?.publicKeyMultibase===did.slice(8));
  assert.equal(matches.length,1,'unique current exact Ed25519 assertion');
  const [key]=matches; assert.deepEqual([key.id,key.type,key.controller,key.publicKeyMultibase], [`${expectedActor}#ed25519multikey`,'Multikey',expectedActor,did.slice(8)]);
  assert.equal(key.revoked,undefined);assert.equal(key.expires,undefined);
  const statements=list(actor.attachment).filter(x=>x?.type==='VerifiableIdentityStatement'); assert.equal(statements.length,1);
  const [statement]=statements; assert.equal(statement.subject,did);assert.equal(statement.alsoKnownAs,expectedActor);
  singleProof(statement,did,undefined);
}
function createAuthority(activity,author,context,post,kind) {
  assert.equal(activity.id,post.id);assert.equal(activity.type,'Create');assert.equal(ref(activity.actor),author.actor);
  const note=activity.object;assert.equal(note?.type,'Note');assert.equal(note.id,post.note);assert.equal(ref(note.attributedTo),author.actor);
  if(kind==='reply')assert.equal(ref(note.inReplyTo),post.root);
  assert.ok([...list(activity.to),...list(activity.cc)].map(ref).includes(PUBLIC),'native public Create');
  singleProof(activity,author.did,context);
}
async function exactDns() {
  const a=await lookup('forte-managed.test',{all:true,family:4});
  assert.ok(process.env.FORTE_EXPECTED_IP);assert.equal(a.length,1);assert.equal(a[0].address,process.env.FORTE_EXPECTED_IP);
}
async function exactFetch(url) {
  await exactDns();
  assert.ok(url.startsWith(ORIGIN+'/'));const res=await fetch(url,{redirect:'error',cache:'no-store',headers:{Accept:'application/activity+json','Cache-Control':'no-cache'},signal:AbortSignal.timeout(15000)});
  assert.equal(res.url,url);
  const contentType=res.headers.get('content-type')??'';
  const mediaType=contentType.split(';',1)[0].trim().toLowerCase();
  const category=['application/activity+json','application/ld+json','application/json','text/html','text/plain'].includes(mediaType)?mediaType:mediaType===''?'missing':'other';
  if(res.status!==200||!/application\/(activity\+json|ld\+json)/i.test(contentType)){
    console.error(`native authority HTTP diagnostic phase=${phase} status=${res.status} contentType=${category}`);
  }
  assert.equal(res.status,200);assert.match(contentType,/application\/(activity\+json|ld\+json)/i);
  const reader=res.body.getReader();let count=0;const chunks=[];try {while(true){const {value,done}=await reader.read();if(done)break;count+=value.length;assert.ok(count<=256*1024);chunks.push(value);}}finally{await reader.cancel().catch(()=>{});}
  return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
}
const manifest=JSON.parse(await readFile(process.argv[2],'utf8'));assert.equal(manifest.origin,ORIGIN);assert.equal(manifest.actors.length,2);
assert.ok(manifest.context.includes(AS));assert.ok(manifest.context.includes('https://w3id.org/fep/c390'));
const evidence=process.argv[3];assert.ok(evidence);
if(process.argv[4]==='withdrawn'){
  phase='prior-raw-signatures';
  const [a,b]=manifest.actors;
  const old=JSON.parse(await readFile(evidence,'utf8'));
  // Immutable prior signatures remain valid, but current fresh HTTPS actor is authoritative.
  actorAuthority(old.actor,a.actor,a.did,manifest.context);
  createAuthority(old.reply,a,manifest.context,a.posts.reply,'reply');
  phase='fresh-withdrawn-actor-http';
  await exactDns();
  const response=await fetch(a.actor,{redirect:'error',cache:'no-store',headers:{Accept:'application/activity+json','Cache-Control':'no-cache'},signal:AbortSignal.timeout(15000)});
  assert.equal(response.url,a.actor);assert.ok([404,410].includes(response.status));await response.body?.cancel();
  phase='unaffected-native-actor';
  actorAuthority(await exactFetch(b.actor),b.actor,b.did,manifest.context);
  createAuthority(await exactFetch(b.posts.reply.id),b,manifest.context,b.posts.reply,'reply');
  console.log('native actor withdrawn: prior signed actor and reply still cryptographically valid offline, actual fresh actor 404/410; unaffected independent actor and reply still verify after restart');
  process.exit(0);
}
const actual=[];
for(const [i,author] of manifest.actors.entries()){phase=`native-actor-http-${i}`;const actor=await exactFetch(author.actor);phase=`native-actor-crypto-${i}`;actorAuthority(actor,author.actor,author.did,manifest.context);const posts={};for(const kind of ['root','reply']){phase=`native-${kind}-http-${i}`;posts[kind]=await exactFetch(author.posts[kind].id);phase=`native-${kind}-crypto-${i}`;createAuthority(posts[kind],author,manifest.context,author.posts[kind],kind);}actual.push({author,actor,posts});}
const [a,b]=actual;assert.notEqual(a.author.did,b.author.did);
// Genuine native signatures deliberately sign incorrect current authority.
// Verify JCS first: denial must not be merely a broken signature.
phase='native-signed-negative-profiles';
for(const {author} of actual){for(const [name,profile] of Object.entries(author.negativeProfiles)){singleProof(profile,author.did,manifest.context);assert.throws(()=>actorAuthority(profile,author.actor,author.did,manifest.context),name);}}
phase='cross-identity-negatives';
assert.throws(()=>actorAuthority(b.actor,a.author.actor,a.author.did,manifest.context));
assert.throws(()=>createAuthority(a.posts.reply,b.author,manifest.context,a.author.posts.reply,'reply'));
for(const modify of [x=>{x.assertionMethod=x.assertionMethod.filter(k=>k.publicKeyMultibase!==a.author.did.slice(8));},x=>{x.assertionMethod.push(x.assertionMethod.find(k=>k.publicKeyMultibase===a.author.did.slice(8)));},x=>{x.attachment.find(k=>k.type==='VerifiableIdentityStatement').alsoKnownAs=b.author.actor;},x=>{x.attachment.find(k=>k.type==='VerifiableIdentityStatement').subject=b.author.did;},x=>{x.id=b.author.actor;}]){const changed=structuredClone(a.actor);modify(changed);assert.throws(()=>actorAuthority(changed,a.author.actor,a.author.did,manifest.context));}
for(const modify of [x=>{x.object.content='tampered'},x=>{x.actor=b.author.actor},x=>{x.object.inReplyTo=b.author.posts.root.note},x=>{x.proof.verificationMethod=b.author.did}]){const changed=structuredClone(a.posts.reply);modify(changed);assert.throws(()=>createAuthority(changed,a.author,manifest.context,a.author.posts.reply,'reply'));}
// Re-fetch the actual actor rather than accepting the one previously read.
phase='fresh-current-actor-reread';
actorAuthority(await exactFetch(a.author.actor),a.author.actor,a.author.did,manifest.context);
await writeFile(evidence,JSON.stringify({actor:a.actor,reply:a.posts.reply}),{mode:0o600});
console.log('qualified native HTTP actor/profile statements and stored root/reply Create raw signatures: two independent native keys; cross-author, missing/duplicate assertion, altered c390, wrong actor/parent/content/key denied');
