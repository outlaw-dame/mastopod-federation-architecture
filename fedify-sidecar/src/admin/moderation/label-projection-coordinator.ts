import type {Redis} from "ioredis";
import {readLabelNegationCheckpoint,projectLabelNegationPage,
  type LabelNegationIndexKeys,type LabelReplayAuthority} from "./label-negation-index.js";

type Checkpoint={cursor:number;head:number};
export type ProjectionAdvance=Readonly<Checkpoint&{caughtUp:boolean;pages:number}>;

/** Shared provider-local projector. Each tick is single-flight, bounded,
 * and checks the active signing generation. Work is independent of the
 * number of connected clients. A scheduler may call advance periodically
 * or following a publication notification; there is no per-client full
 * scan and no unmanaged background timer.
 *
 * Caller supplies freshly admitted authority and a command-timeout Redis
 * connection. This is not a distributed leader lock: concurrent processes
 * use the existing atomic cursor CAS. Uncertain writes are reconciled by a
 * fresh checkpoint, never retried blindly.
 */
export class LabelProjectionCoordinator {
  private inflight:Promise<ProjectionAdvance>|undefined;
  private readonly authority:LabelReplayAuthority;
  constructor(private readonly redis:Redis,private readonly keys:LabelNegationIndexKeys,
    authority:LabelReplayAuthority,private readonly maxPages=4){
    if(!Number.isSafeInteger(maxPages)||maxPages<1||maxPages>16)throw Error("Invalid label projection tick budget");
    this.authority=Object.freeze({did:authority.did,key:authority.key});
  }
  advance():Promise<ProjectionAdvance>{
    if(this.inflight)return this.inflight;
    const work=this.tick();
    this.inflight=work;
    void work.then(()=>{if(this.inflight===work)this.inflight=undefined;},
      ()=>{if(this.inflight===work)this.inflight=undefined;});
    return work;
  }
  private checkpoint(){return readLabelNegationCheckpoint(this.redis,this.keys,this.authority,true);}
  private async tick():Promise<ProjectionAdvance>{
    let state=await this.checkpoint(),pages=0;
    while(state.cursor<state.head&&pages<this.maxPages){
      const before=state;
      try{
        const projected=await projectLabelNegationPage(this.redis,this.keys,this.authority,before.cursor,64);
        if(projected.cursor<before.cursor||projected.cursor>Number.MAX_SAFE_INTEGER)
          throw Error("Invalid projection tick outcome");
      }catch(error){
        // A peer or our own uncertain commit may have advanced the CAS.
        // Only authoritative progress permits continuation. If unchanged,
        // stop and propagate the original fault (including invalid labels).
        state=await this.checkpoint();
        if(state.cursor<=before.cursor||state.head<before.head)throw error;
        pages++;
        continue;
      }
      state=await this.checkpoint();
      if(state.cursor<=before.cursor||state.head<before.head)
        throw Error("Label projection did not advance");
      pages++;
    }
    return Object.freeze({...state,pages,caughtUp:state.cursor===state.head});
  }
}
