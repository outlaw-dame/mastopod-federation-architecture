import { afterAll, describe, expect, it } from 'vitest';
import pg, { type Pool } from 'pg';
import { randomUUID } from 'node:crypto';
import { PostgresAtProfileConsentFence, passesAtProfileConsentFence } from '../service/PostgresAtProfileConsentFence.js';
const enabled=process.env['PAPEL_CONSENT_PG_PROOF']==='confirmed';
const restarting=process.env['PAPEL_CONSENT_PG_RESTART']==='confirmed';
const a='3jzfcijpj2z2a',b='3jzfcijpj2z2b',c='3jzfcijpj2z2c',d='3jzfcijpj2z2d';
const marker='did:plc:papel-disposable-restart-fixture';
const did=()=> 'did:plc:'+randomUUID();
const poolFor=(role:string)=>new pg.Pool({connectionString:process.env['PAPEL_CONSENT_'+role.toUpperCase()+'_TEST_URL'],max:4,connectionTimeoutMillis:3000,statement_timeout:5000,lock_timeout:2000});
describe('AT profile consent predicate',()=>{
  it('does not authorize unknown, malformed or pending states',()=>{
    expect(passesAtProfileConsentFence(null,a)).toBe(false);
    const state={did:marker,revision:b,decision:'allow' as const,blocked_through:a,purge_pending:false,generation:'1'};
    expect(passesAtProfileConsentFence(state,a)).toBe(false);
    expect(passesAtProfileConsentFence(state,b)).toBe(true);
    expect(passesAtProfileConsentFence(state,'invalid')).toBe(false);
    expect(passesAtProfileConsentFence({...state,purge_pending:true},c)).toBe(false);
    expect(passesAtProfileConsentFence({...state,decision:'conflict'},c)).toBe(false);
    expect(passesAtProfileConsentFence({...state,revision:'invalid'},c)).toBe(false);
    expect(passesAtProfileConsentFence({...state,blocked_through:d},c)).toBe(false);
    expect(passesAtProfileConsentFence({...state,generation:'9223372036854775808'},c)).toBe(false);
    expect(passesAtProfileConsentFence({...state,did:'not a did'},c)).toBe(false);
  });
});
describe.skipIf(!enabled || restarting)('restricted durable profile consent store',()=>{
  const observerPool=poolFor('observer'),readerPool=poolFor('reader'),purgerPool=poolFor('purger');
  const observe=new PostgresAtProfileConsentFence(observerPool);
  const reader=new PostgresAtProfileConsentFence(readerPool);
  const purge=new PostgresAtProfileConsentFence(purgerPool);
  afterAll(()=>Promise.all([observerPool.end(),readerPool.end(),purgerPool.end()]));
  it('retains the withdrawal barrier across replay and exact receipt acknowledgment',async()=>{
    const id=did();
    expect(await reader.read(id)).toBeNull();
    const first=await observe.observe(id,a,'allow');
    expect(passesAtProfileConsentFence(first,a)).toBe(true);
    const denied=await observe.observe(id,b,'deny');
    expect(denied.purge_pending).toBe(true);
    expect(await observe.observe(id,a,'allow')).toEqual(denied);
    const later=await observe.observe(id,c,'allow');
    expect(later.purge_pending).toBe(true);
    expect(await purge.acknowledgePurge(denied)).toBe(false);
    expect(await purge.acknowledgePurge(later)).toBe(true);
    expect(await purge.acknowledgePurge(later)).toBe(false);
    const current=await reader.read(id);
    expect(current?.blocked_through).toBe(b);
    expect(passesAtProfileConsentFence(current,a)).toBe(false);
    expect(passesAtProfileConsentFence(current,c)).toBe(true);
  });
  it('reconciles historical withdrawals without rolling back the current decision',async()=>{
    const id=did();
    await observe.observe(id,d,'allow');
    const first=await observe.observe(id,a,'deny');
    expect(first).toMatchObject({revision:d,decision:'allow',blocked_through:a,purge_pending:true});
    const next=await observe.observe(id,b,'deny');
    expect(next).toMatchObject({revision:d,decision:'allow',blocked_through:b,purge_pending:true});
    expect(await purge.acknowledgePurge(first)).toBe(false);
    expect(await purge.acknowledgePurge(next)).toBe(true);
    const current=await reader.read(id);
    expect(await observe.observe(id,a,'deny')).toEqual(current);
    expect(await observe.observe(id,b,'deny')).toEqual(current);
    expect(passesAtProfileConsentFence(current,b)).toBe(false);
    expect(passesAtProfileConsentFence(current,d)).toBe(true);
  });
  it('quarantines inconsistent observations at the same verified revision',async()=>{
    const id=did();
    await observe.observe(id,b,'allow');
    const state=await observe.observe(id,b,'deny');
    expect(state.decision).toBe('conflict');
    expect(state.purge_pending).toBe(true);
    expect(await observe.observe(id,b,'allow')).toEqual(state);
    expect(await purge.acknowledgePurge(state)).toBe(true);
    expect(passesAtProfileConsentFence(await reader.read(id),c)).toBe(false);
  });
  it('serializes multiple workers without rolling back the revision',async()=>{
    const id=did();
    await Promise.all([observe.observe(id,a,'allow'),observe.observe(id,d,'deny'),observe.observe(id,b,'allow'),observe.observe(id,c,'allow')]);
    const s=await reader.read(id);
    expect(s).toMatchObject({revision:d,decision:'deny',purge_pending:true,blocked_through:d});
    expect(await reader.read(did())).toBeNull();
  });
  it('discovers bounded pending withdrawals with exact keyset order and scoped access',async()=>{
    const prefix='did:plc:recovery-'+randomUUID()+'-';
    const ids=[prefix+'a',prefix+'b',prefix+'c',prefix+'d'];
    for(const id of ids) await observe.observe(id,b,'deny');
    const completed=await reader.read(ids[1]!);
    expect(completed).not.toBeNull();
    expect(await purge.acknowledgePurge(completed!)).toBe(true);
    const first=await purge.listPending(prefix,2);
    expect(first.map(s=>s.did)).toEqual([ids[0],ids[2]]);
    const second=await purge.listPending(first[1]!.did,1);
    expect(second.map(s=>s.did)).toEqual([ids[3]]);
    // A new earlier identity is found in the next fresh sweep.
    const earlier=prefix+'0';
    await observe.observe(earlier,c,'deny');
    expect((await purge.listPending(prefix,2)).map(s=>s.did)).toEqual([earlier,ids[0]]);
    await expect(reader.listPending(null,1)).rejects.toMatchObject({code:'42501'});
    await expect(observe.listPending(null,1)).rejects.toMatchObject({code:'42501'});
    await expect(purge.listPending(null,101)).rejects.toThrow('Invalid withdrawal recovery page');
    await expect(purgerPool.query('SELECT papel_search_consent.list_pending_profiles(NULL,101)')).rejects.toMatchObject({code:'22023'});
  });
  it('reads a bounded batch with exact missing and present identities',async()=>{
    const allowed=did(),denied=did(),unknown=did();
    await observe.observe(allowed,a,'allow');
    await observe.observe(denied,b,'deny');
    const states=await reader.readMany([unknown,denied,allowed]);
    expect([...states.keys()]).toEqual([unknown,denied,allowed]);
    expect(states.get(unknown)).toBeNull();
    expect(states.get(denied)).toEqual(await reader.read(denied));
    expect(states.get(allowed)).toEqual(await reader.read(allowed));
    expect(passesAtProfileConsentFence(states.get(unknown)??null,c)).toBe(false);
    expect(passesAtProfileConsentFence(states.get(denied)??null,c)).toBe(false);
    expect(passesAtProfileConsentFence(states.get(allowed)??null,c)).toBe(true);
    expect((await reader.readMany([])).size).toBe(0);
    await expect(reader.readMany([allowed,allowed])).rejects.toThrow('Invalid profile consent batch');
    await expect(reader.readMany(Array.from({length:101},()=>did()))).rejects.toThrow('Invalid profile consent batch');
    await expect(readerPool.query('SELECT * FROM papel_search_consent.read_profiles($1::text[])',[[allowed,allowed]])).rejects.toMatchObject({code:'22023'});
    await expect(observe.readMany([allowed])).rejects.toMatchObject({code:'42501'});
    await expect(purge.readMany([allowed])).rejects.toMatchObject({code:'42501'});
  });
  it('enforces distinct restricted database roles and bounded inputs',async()=>{
    await expect(reader.observe(did(),a,'allow')).rejects.toMatchObject({code:'42501'});
    const s=await observe.observe(did(),b,'deny');
    await expect(observe.acknowledgePurge(s)).rejects.toMatchObject({code:'42501'});
    for(const pool of [observerPool,readerPool,purgerPool]) {
      await expect(pool.query('SELECT * FROM papel_search_consent.at_profile')).rejects.toMatchObject({code:'42501'});
    }
    await expect(observe.observe(did(),'invalid','allow')).rejects.toMatchObject({code:'22023'});
    expect(await observe.observe(marker,b,'deny')).toMatchObject({decision:'deny',purge_pending:true,revision:b});
  });
});
describe.skipIf(!enabled || !restarting)('durable profile consent after database restart',()=>{
  it('retains the exact pending withdrawal',async()=>{
    const pool=poolFor('purger');
    try {
      const store=new PostgresAtProfileConsentFence(pool);
      const s=await store.read(marker);
      expect(s).toMatchObject({revision:b,decision:'deny',blocked_through:b,purge_pending:true,generation:'1'});
      expect(passesAtProfileConsentFence(s,c)).toBe(false);
      const page=await store.listPending(null,100);
      expect(page.some(row=>row.did===marker && row.purge_pending===true)).toBe(true);
    }finally{await pool.end();}
  });
});


describe('durable response contract',()=>{
  const state={did:marker,revision:b,decision:'allow' as const,blocked_through:a,purge_pending:false,generation:'2'};
  const store=(rows:unknown[])=>new PostgresAtProfileConsentFence({query:async()=>({rows})} as unknown as Pool);
  it('distinguishes an explicit missing identity from incomplete or mismatched evidence',async()=>{
    expect(await store([{state:null}]).read(marker)).toBeNull();
    await expect(store([]).read(marker)).rejects.toThrow('Incomplete profile consent read');
    await expect(store([{state:{...state,did:'did:plc:other'}}]).read(marker)).rejects.toThrow('Invalid durable profile consent evidence');
    await expect(store([{state:{...state,generation:2}}]).observe(marker,b,'allow')).rejects.toThrow('Invalid durable profile consent evidence');
    await expect(store([{state:{...state,blocked_through:d}}]).read(marker)).rejects.toThrow('Invalid durable profile consent evidence');
  });
  it('requires complete batch states and exact receipt types',async()=>{
    await expect(store([{did:marker,state:{...state,purge_pending:'false'}}]).readMany([marker])).rejects.toThrow('Invalid durable profile consent evidence');
    expect(await store([{did:marker,state:null}]).readMany([marker])).toEqual(new Map([[marker,null]]));
    await expect(store([{changed:'true'}]).acknowledgePurge(state)).rejects.toThrow('Incomplete profile withdrawal receipt');
    await expect(store([]).acknowledgePurge(state)).rejects.toThrow('Incomplete profile withdrawal receipt');
    expect(await store([{changed:false}]).acknowledgePurge(state)).toBe(false);
  });
  it('rejects inconsistent recovery responses before mutation',async()=>{
    await expect(store([{state}]).listPending(null,1)).rejects.toThrow('Invalid withdrawal recovery response');
    const pending={...state,purge_pending:true};
    await expect(store([{state:pending},{state:pending}]).listPending(null,2)).rejects.toThrow('Invalid withdrawal recovery response');
    await expect(store([{state:pending}]).listPending(marker,1)).rejects.toThrow('Invalid withdrawal recovery response');
  });
});
