import { describe,expect,it,vi } from 'vitest';
import { recoverAtProfileWithdrawalPage } from '../service/AtProfileWithdrawalRecovery.js';
import type { AtProfileConsentState } from '../service/PostgresAtProfileConsentFence.js';

const state=(suffix:string):AtProfileConsentState=>({
  did:'did:plc:fixture-'+suffix, revision:'3jzfcijpj2z2b',decision:'deny',
  blocked_through:'3jzfcijpj2z2b',purge_pending:true,generation:'1',
});
const a=state('a'),b=state('b'),c=state('c');
function fixture(rows:AtProfileConsentState[]){
  const states=new Map(rows.map(row=>[row.did,{...row}]));
  const store={
    listPending:vi.fn(async(after:string|null,limit:number)=>[...states.values()]
      .filter(row=>row.purge_pending&&(after===null||row.did>after)).sort((x,y)=>x.did<y.did?-1:1).slice(0,limit)),
    read:vi.fn(async(id:string)=>states.get(id)??null),
    acknowledgePurge:vi.fn(async(row:AtProfileConsentState)=>{
      const current=states.get(row.did);
      if(!current||!current.purge_pending||current.generation!==row.generation)return false;
      states.set(row.did,{...current,purge_pending:false});
      return true;
    }),
  };
  const purger={content:{deleteByAuthor:vi.fn(async(_author:{did:string})=>{})},
    authors:{deleteByDid:vi.fn(async(_did:string)=>{})}};
  return {states,store,purger};
}
describe('bounded profile withdrawal recovery',()=>{
  it('continues healthy records while retaining failed work for a later sweep',async()=>{
    const {store,purger,states}=fixture([a,b,c]);
    purger.authors.deleteByDid.mockRejectedValueOnce(new Error('fixture unavailable'));
    const first=await recoverAtProfileWithdrawalPage(store,purger,{after:null,limit:2});
    expect(first).toEqual({examined:2,acknowledged:1,superseded:0,noLongerPending:0,failed:1,nextAfter:b.did,stopped:false});
    expect(states.get(a.did)?.purge_pending).toBe(true);
    expect(states.get(b.did)?.purge_pending).toBe(false);
    const second=await recoverAtProfileWithdrawalPage(store,purger,{after:first.nextAfter,limit:2});
    expect(second).toMatchObject({examined:1,acknowledged:1,failed:0,nextAfter:null});
    expect(await recoverAtProfileWithdrawalPage(store,purger,{after:null,limit:2})).toMatchObject({examined:1,acknowledged:1,nextAfter:null});
    expect([...states.values()].every(row=>!row.purge_pending)).toBe(true);
  });
  it('stops at a cancellation boundary without advancing beyond attempted work',async()=>{
    const {store,purger}=fixture([a,b,c]);
    const controller=new AbortController();
    purger.authors.deleteByDid.mockImplementationOnce(async()=>{controller.abort();});
    const result=await recoverAtProfileWithdrawalPage(store,purger,{after:null,limit:3,signal:controller.signal});
    expect(result).toMatchObject({examined:1,acknowledged:1,nextAfter:a.did,stopped:true});
    expect(store.read).toHaveBeenCalledTimes(1);
    store.listPending.mockClear();
    expect(await recoverAtProfileWithdrawalPage(store,purger,{after:a.did,limit:3,signal:controller.signal})).toMatchObject({examined:0,stopped:true,nextAfter:a.did});
    expect(store.listPending).not.toHaveBeenCalled();
  });
  it('rejects invalid page ordering before processing any record',async()=>{
    const {store,purger}=fixture([a,b]);
    store.listPending.mockResolvedValueOnce([b,a]);
    await expect(recoverAtProfileWithdrawalPage(store,purger,{after:null,limit:2})).rejects.toThrow('Invalid withdrawal recovery response');
    expect(store.read).not.toHaveBeenCalled();
    expect(purger.content.deleteByAuthor).not.toHaveBeenCalled();
  });
  it('rejects a malformed durable state anywhere in the page before mutation',async()=>{
    const {store,purger}=fixture([a,b]);
    store.listPending.mockResolvedValueOnce([a,{...b,generation:'0'}]);
    await expect(recoverAtProfileWithdrawalPage(store,purger,{after:null,limit:2})).rejects.toThrow('Invalid withdrawal recovery response');
    expect(store.read).not.toHaveBeenCalled();
    expect(purger.content.deleteByAuthor).not.toHaveBeenCalled();
  });
  it('retains validated page identities despite subsequent source array mutation',async()=>{
    const {store,purger}=fixture([a,b]);
    const rows=[{...a},{...b}];
    store.listPending.mockResolvedValueOnce(rows);
    purger.content.deleteByAuthor.mockImplementationOnce(async()=>{
      rows[1]!.did=c.did;
      rows.push({...c});
    });
    expect(await recoverAtProfileWithdrawalPage(store,purger,{after:null,limit:2})).toMatchObject({
      examined:2,acknowledged:2,nextAfter:b.did,stopped:false});
    expect(store.read.mock.calls.map(([did])=>did)).toEqual([a.did,b.did]);
  });
  it('reports cancellation at the end of the last attempted item without resetting the cursor',async()=>{
    const {store,purger}=fixture([a]);
    const controller=new AbortController();
    purger.authors.deleteByDid.mockImplementationOnce(async()=>{controller.abort();});
    expect(await recoverAtProfileWithdrawalPage(store,purger,{after:null,limit:2,signal:controller.signal})).toMatchObject({
      examined:1,acknowledged:1,nextAfter:a.did,stopped:true});
  });
  it('distinguishes superseded and already-completed work',async()=>{
    const {store,purger,states}=fixture([a,b]);
    store.read.mockResolvedValueOnce({...a,purge_pending:false});
    store.acknowledgePurge.mockResolvedValueOnce(false);
    expect(await recoverAtProfileWithdrawalPage(store,purger,{after:null,limit:3})).toMatchObject({
      examined:2,acknowledged:0,superseded:1,noLongerPending:1,failed:0,nextAfter:null});
    expect(states.get(b.did)?.purge_pending).toBe(true);
  });
});
