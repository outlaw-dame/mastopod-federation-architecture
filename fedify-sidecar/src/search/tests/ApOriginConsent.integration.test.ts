import { afterAll,describe,expect,it } from 'vitest';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { PostgresApOriginConsent, PostgresApOriginConsentReader, matchesApOriginConsent, type ApOriginEvidence } from '../service/ApOriginConsent.js';
const enabled=process.env['PAPEL_AP_ORIGIN_PROOF']==='confirmed';
const restarting=process.env['PAPEL_CONSENT_PG_RESTART']==='confirmed';
const actorUri='https://origin.example/users/alice';
const marker='https://origin.example/notes/papel-restart';
const observation=(objectUri:string,decision:'allow'|'deny',digest:string):ApOriginEvidence=>({actorUri,objectUri,decision,digest:digest.repeat(64)});
const pool=(role:string)=>new pg.Pool({connectionString:process.env['PAPEL_CONSENT_'+role.toUpperCase()+'_TEST_URL'],max:2,connectionTimeoutMillis:3000,statement_timeout:5000});
describe.skipIf(!enabled)('durable AP origin consent observation',()=>{
  const p=pool('observer'),q=pool('observer'),reader=pool('reader');
  const first=new PostgresApOriginConsent(p),second=new PostgresApOriginConsent(q);
  const read=new PostgresApOriginConsentReader(reader);
  afterAll(()=>Promise.all([p.end(),q.end(),reader.end()]));
  it.skipIf(restarting)('serializes independent observations and never regrants after withdrawal',async()=>{
    const uri='https://origin.example/notes/'+randomUUID();
    const initial=await first.observe(observation(uri,'allow','a'),null);
    expect(initial?.generation).toBe('1');
    expect(await read.read(observation(uri,'allow','a'))).toEqual(initial);
    expect(matchesApOriginConsent(await read.read(observation(uri,'allow','a')),observation(uri,'allow','a'))).toBe(true);
    expect(matchesApOriginConsent(await read.read(observation(uri,'allow','a')),observation(uri,'allow','b'))).toBe(false);
    expect(await read.read({...observation(uri,'allow','a'),actorUri:'https://origin.example/users/bob'})).toBeNull();
    const changed=await first.observe(observation(uri,'allow','b'),'1');
    expect(changed?.generation).toBe('2');
    expect(await second.observe(observation(uri,'allow','c'),'1')).toBeNull();
    await Promise.all([first.observe(observation(uri,'allow','d'),'2'),second.observe(observation(uri,'deny','e'),'1')]);
    const denied=await first.observe(observation(uri,'allow','a'),null);
    expect(denied?.decision).toBe('deny');
    expect(matchesApOriginConsent(await read.read(observation(uri,'allow','a')),observation(uri,'allow','a'))).toBe(false);
    await expect(reader.query('SELECT * FROM papel_search_consent.ap_origin')).rejects.toMatchObject({code:'42501'});
    expect(await first.observe({...observation(uri,'deny','f'),actorUri:'https://origin.example/users/bob'},null)).toBeNull();
    await expect(new PostgresApOriginConsent(reader).observe(observation(uri,'allow','a'),null)).rejects.toMatchObject({code:'42501'});
    await expect(p.query('SELECT * FROM papel_search_consent.ap_origin')).rejects.toMatchObject({code:'42501'});
  });
  it.skipIf(restarting)('retains a withdrawal across restart',async()=>{
    await first.observe(observation(marker,'allow','a'),null);
    expect(await first.observe(observation(marker,'deny','b'),'1')).toMatchObject({decision:'deny',generation:'2'});
  });
  it.skipIf(!restarting)('refuses an old allow after restart',async()=>{
    expect(await read.read(observation(marker,'allow','a'))).toMatchObject({decision:'deny',generation:'2'});
    expect(await second.observe(observation(marker,'allow','a'),null)).toMatchObject({decision:'deny',generation:'2'});
  });
});
