import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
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
  it('retains non-hosted single-credential compatibility over HTTPS',()=>{
    expect(readOpenSearchTransportConfig('reader',{OPENSEARCH_URL:tls.opensearchUrl,OPENSEARCH_USERNAME:'fixture',OPENSEARCH_PASSWORD:'fixture'})).toMatchObject({opensearchUsername:'fixture',opensearchSslVerify:true});
  });
});
