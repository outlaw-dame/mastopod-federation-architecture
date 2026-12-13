import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { Client } from '@opensearch-project/opensearch';
import { openSearchClientOptions, readOpenSearchTransportConfig } from '../service/OpenSearchTransport.js';

const local = { opensearchUrl:'http://127.0.0.1:9200',opensearchSslVerify:false };
const tls = { opensearchUrl:'https://opensearch.railway.internal:9200',opensearchSslVerify:true };
const hosted = {
  OPENSEARCH_REQUIRE_TLS:'true',
  OPENSEARCH_URL:tls.opensearchUrl,
  OPENSEARCH_USERNAME:'fixture-writer',OPENSEARCH_PASSWORD:'fixture-writer-only',
  OPENSEARCH_READER_USERNAME:'fixture-reader',OPENSEARCH_READER_PASSWORD:'fixture-reader-only',
  OPENSEARCH_BOOTSTRAP_USERNAME:'fixture-bootstrap',OPENSEARCH_BOOTSTRAP_PASSWORD:'fixture-bootstrap-only',
};
let dir: string;
let ca: string;
let leaf: string;
beforeAll(()=>{
  dir=mkdtempSync(join(tmpdir(),'papel-search-ca-'));
  for (const [name,isCA] of [['ca',true],['leaf',false]] as const) {
    execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=Disposable fixture '+name,
      '-addext','basicConstraints=critical,CA:'+(isCA?'TRUE':'FALSE'),'-keyout',join(dir,name+'.key'),'-out',join(dir,name+'.pem')],{stdio:'ignore'});
  }
  ca=readFileSync(join(dir,'ca.pem'),'utf8');
  leaf=readFileSync(join(dir,'leaf.pem'),'utf8');
  execFileSync('openssl',['req','-new','-newkey','rsa:2048','-nodes','-subj','/CN=Disposable server','-keyout',join(dir,'server.key'),'-out',join(dir,'server.csr')],{stdio:'ignore'});
  for(const [name,ip] of [['valid','127.0.0.1'],['other','192.0.2.1']]){
    writeFileSync(join(dir,name+'.ext'),'basicConstraints=critical,CA:FALSE\nsubjectAltName=IP:'+ip+'\nextendedKeyUsage=serverAuth\n');
    execFileSync('openssl',['x509','-req','-in',join(dir,'server.csr'),'-CA',join(dir,'ca.pem'),'-CAkey',join(dir,'ca.key'),'-CAcreateserial','-days','1','-extfile',join(dir,name+'.ext'),'-out',join(dir,name+'.pem')],{stdio:'ignore'});
  }
});
afterAll(()=>{ if(dir)rmSync(dir,{recursive:true,force:true}); });
describe('OpenSearch transport policy',()=>{
  it('preserves unauthenticated disposable HTTP compatibility',()=>{
    expect(openSearchClientOptions(local)).toEqual({node:'http://127.0.0.1:9200/'});
  });
  it('requires verified HTTPS and scoped credentials in hosted mode',()=>{
    expect(()=>openSearchClientOptions({...local,opensearchRequireTls:true})).toThrow();
    expect(()=>openSearchClientOptions({...tls,opensearchRequireTls:true})).toThrow();
    expect(()=>openSearchClientOptions({...tls,opensearchSslVerify:false})).toThrow();
    expect(()=>openSearchClientOptions({...tls,opensearchRequireTls:true,opensearchUsername:'admin',opensearchPassword:'fixture'})).toThrow();
  });
  it('rejects incomplete credentials, credential-bearing URLs and cleartext authentication',()=>{
    expect(()=>openSearchClientOptions({...tls,opensearchUsername:'fixture'})).toThrow();
    expect(()=>openSearchClientOptions({...local,opensearchUsername:'fixture',opensearchPassword:'fixture'})).toThrow();
    expect(()=>openSearchClientOptions({...tls,opensearchUrl:'https://fixture:fixture@localhost:9200'})).toThrow();
  });
  it('accepts only explicit CA certificate bundles, never a leaf or malformed text',()=>{
    expect(openSearchClientOptions({...tls,opensearchCaPem:ca})).toMatchObject({ssl:{rejectUnauthorized:true,ca:[ca.trim()]}});
    expect(()=>openSearchClientOptions({...tls,opensearchCaPem:leaf})).toThrow('Invalid OpenSearch CA bundle');
    expect(()=>openSearchClientOptions({...tls,opensearchCaPem:ca+'not a certificate'})).toThrow();
    expect(()=>openSearchClientOptions({...tls,opensearchCaPem:''})).toThrow();
  });
  it('separates reader, writer and bootstrap credentials in strict mode',()=>{
    for(const role of ['writer','reader','bootstrap'] as const) {
      const opts=openSearchClientOptions(readOpenSearchTransportConfig(role,{...hosted,OPENSEARCH_CA_PEM:ca}));
      expect(opts.auth).toEqual({username:'fixture-'+role,password:'fixture-'+role+'-only'});
      expect(opts.ssl?.rejectUnauthorized).toBe(true);
    }
    expect(()=>readOpenSearchTransportConfig('reader',{...hosted,OPENSEARCH_READER_PASSWORD:undefined})).toThrow();
    expect(()=>readOpenSearchTransportConfig('writer',{...hosted,OPENSEARCH_READER_USERNAME:hosted.OPENSEARCH_USERNAME})).toThrow();
    expect(()=>readOpenSearchTransportConfig('writer',{...hosted,OPENSEARCH_BOOTSTRAP_PASSWORD:hosted.OPENSEARCH_PASSWORD})).toThrow();
  });
  it('uses the real client TLS stack with explicit trust and hostname verification',async()=>{
    for(const fixture of ['valid','other']){
      const server=createServer({key:readFileSync(join(dir,'server.key')),cert:readFileSync(join(dir,fixture+'.pem'))},(_req,res)=>{
        res.writeHead(200,{'content-type':'application/json'});
        res.end(JSON.stringify({name:'disposable',version:{number:'3.10.1'}}));
      });
      await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
      try {
        const url='https://127.0.0.1:'+(server.address() as AddressInfo).port;
        for(const trust of [undefined,ca]){
          const client=new Client({...openSearchClientOptions({opensearchUrl:url,opensearchSslVerify:true,opensearchCaPem:trust}),maxRetries:0,requestTimeout:2000});
          try {
            if(fixture==='valid' && trust) expect((await client.info()).body.version.number).toBe('3.10.1');
            else await expect(client.info()).rejects.toThrow();
          }finally{await client.close();}
        }
      }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));}
    }
  },15000);
  it('retains non-hosted single-credential compatibility over HTTPS',()=>{
    expect(readOpenSearchTransportConfig('reader',{OPENSEARCH_URL:tls.opensearchUrl,OPENSEARCH_USERNAME:'fixture',OPENSEARCH_PASSWORD:'fixture'})).toMatchObject({opensearchUsername:'fixture',opensearchSslVerify:true});
  });
});
