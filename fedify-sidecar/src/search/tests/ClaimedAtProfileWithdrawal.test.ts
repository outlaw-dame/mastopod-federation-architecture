import { describe,expect,it,vi } from 'vitest';
import { reconcileClaimedAtProfileWithdrawal, type AtPurgeClaim, type AtPurgeOutcome } from '../service/ClaimedAtProfileWithdrawal.js';
const did='did:plc:fixture-claim';
const fixture=()=>{
  const claims={
    claim:vi.fn(async(id:string,claimId:string):Promise<AtPurgeClaim|null>=>({did:id,claimId,generation:'2'})),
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
