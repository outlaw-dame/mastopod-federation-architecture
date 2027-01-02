import { describe,expect,it,vi } from 'vitest';
import { reconcileClaimedAtProfileWithdrawal, settleRecordedPurgePage, type AtPurgeClaim, type AtPurgeOutcome } from '../service/ClaimedAtProfileWithdrawal.js';
const did='did:plc:fixture-claim';
const fixture=()=>{
  const claims={
    claim:vi.fn(async(id:string,claimId:string):Promise<AtPurgeClaim|null>=>({did:id,claimId,generation:'2'})),
    recordConfirmed:vi.fn(async(_claim:AtPurgeClaim,_step:'content'|'authors')=>true),
    finishConfirmed:vi.fn(async(_claim:AtPurgeClaim):Promise<AtPurgeOutcome>=>'acknowledged'),
  };
  const purger={content:{deleteByAuthor:vi.fn(async(_author:{did:string})=>{})},authors:{deleteByDid:vi.fn(async(_did:string)=>{})}};
  return {claims,purger,controller:new AbortController()};
};
describe('claimed AT withdrawal candidate',()=>{
  it('does not dispatch when another worker holds the claim',async()=>{
    const {claims,purger,controller}=fixture();
    claims.claim.mockResolvedValueOnce(null);
    expect(await reconcileClaimedAtProfileWithdrawal(did,claims,purger,controller.signal)).toBe('not_claimed');
    expect(purger.content.deleteByAuthor).not.toHaveBeenCalled();
    expect(claims.finishConfirmed).not.toHaveBeenCalled();
  });
  it('retains an uncertain deletion claim without settling',async()=>{
    const {claims,purger,controller}=fixture();
    purger.authors.deleteByDid.mockRejectedValueOnce(new Error('fixture uncertain completion'));
    await expect(reconcileClaimedAtProfileWithdrawal(did,claims,purger,controller.signal)).rejects.toThrow('fixture uncertain completion');
    expect(claims.recordConfirmed).toHaveBeenCalledTimes(1);
    expect(claims.finishConfirmed).not.toHaveBeenCalled();
  });
  it('awaits both operations and settles the exact claim even after caller cancellation',async()=>{
    const {claims,purger,controller}=fixture();
    purger.content.deleteByAuthor.mockImplementationOnce(async()=>{controller.abort();});
    expect(await reconcileClaimedAtProfileWithdrawal(did,claims,purger,controller.signal)).toBe('acknowledged');
    expect(purger.authors.deleteByDid).toHaveBeenCalledWith(did);
    expect(claims.finishConfirmed).toHaveBeenCalledWith({did,claimId:claims.claim.mock.calls[0]![1],generation:'2'});
  });
  it('rejects a mismatched claim before dispatch',async()=>{
    const {claims,purger,controller}=fixture();
    claims.claim.mockImplementationOnce(async(_id,claimId)=>({did:'did:plc:other',claimId,generation:'2'}));
    await expect(reconcileClaimedAtProfileWithdrawal(did,claims,purger,controller.signal)).rejects.toThrow('Invalid durable purge claim evidence');
    expect(purger.content.deleteByAuthor).not.toHaveBeenCalled();
    expect(claims.finishConfirmed).not.toHaveBeenCalled();
  });
});

it('does not dispatch the author deletion after an uncertain content receipt',async()=>{
  const {claims,purger,controller}=fixture();
  claims.recordConfirmed.mockRejectedValueOnce(new Error('receipt unavailable'));
  await expect(reconcileClaimedAtProfileWithdrawal(did,claims,purger,controller.signal)).rejects.toThrow('receipt unavailable');
  expect(purger.authors.deleteByDid).not.toHaveBeenCalled();
  expect(claims.finishConfirmed).not.toHaveBeenCalled();
});
it('validates the entire bounded recorded page before settling anything',async()=>{
  const claim={did,claimId:'12345678-1234-4234-8234-123456789abc',generation:'2'};
  const store={listConfirmed:vi.fn(async()=>[claim,{...claim,did:'invalid'}]),finishConfirmed:vi.fn(async():Promise<AtPurgeOutcome>=>'acknowledged')};
  await expect(settleRecordedPurgePage(store,null,2,new AbortController().signal)).rejects.toThrow('Invalid durable purge claim evidence');
  expect(store.finishConfirmed).not.toHaveBeenCalled();
  store.listConfirmed.mockResolvedValueOnce([claim]);
  expect(await settleRecordedPurgePage(store,null,2,new AbortController().signal)).toEqual({examined:1,acknowledged:1,pending:0,unavailable:0,nextAfter:null});
  expect(store.finishConfirmed).toHaveBeenCalledWith(claim);
});
