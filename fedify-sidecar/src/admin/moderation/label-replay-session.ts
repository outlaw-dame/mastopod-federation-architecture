import type {Redis} from "ioredis";
import {performance} from "node:perf_hooks";
import {readLabelNegationCheckpoint,readIndexedLabelBackfill,readVerifiedLabelLivePage,LabelProjectionLagError,
  type LabelNegationIndexKeys,type LabelReplayAuthority} from "./label-negation-index.js";

export class LabelReplayCursorAheadError extends Error {
  constructor(){super('Label replay cursor ahead');this.name='LabelReplayCursorAheadError';}
}
const MAX_PAGE=64;
const MAX_LEASE_MS=60_000;
type Event={readonly seq:number;readonly frame:Uint8Array};
export type LabelReplayDelivery=Readonly<{phase:"history"|"live";cursor:number;head:number;events:readonly Event[]}>;

/**
 * Internal, bounded replay-to-live session. No socket, timer, polling loop,
 * route, per-client history scan or automatic retry. The caller must supply
 * a freshly authenticated labeler authority and enforce public admission,
 * connection limits and send backpressure. A new session must re-resolve
 * authority; this lease is NOT a production key-rotation protocol.
 *
 * The initial sequence fence separates history from live events. Historic
 * pages may suppress positives retracted through their current index
 * snapshot; later negations still arrive in sequence as live events.
 * Each returned page must be acknowledged by the same local caller after
 * delivery. Failed/ambiguous delivery closes the session, never advances
 * the server cursor; reconnect with the last client-observed sequence.
 */
export class LabelReplaySession {
  private pending:LabelReplayDelivery|null=null;
  private busy=false;
  private closed=false;
  private constructor(private readonly redis:Redis,private readonly keys:LabelNegationIndexKeys,
    private readonly authority:LabelReplayAuthority,private position:number,
    readonly boundary:number,private readonly expiresAt:number,private readonly signal?:AbortSignal){}
  static async open(redis:Redis,keys:LabelNegationIndexKeys,authority:LabelReplayAuthority,
    options:{cursor?:number;leaseMs?:number;signal?:AbortSignal}={}){
    const lease=options.leaseMs??MAX_LEASE_MS;
    if(!Number.isSafeInteger(lease)||lease<1||lease>MAX_LEASE_MS||
      (options.cursor!==undefined&&(!Number.isSafeInteger(options.cursor)||options.cursor<0)))
      throw new Error("Invalid label replay admission");
    options.signal?.throwIfAborted();
    const deadline=performance.now()+lease;
    const stable=Object.freeze({did:authority.did,key:authority.key});
    const checkpoint=await readLabelNegationCheckpoint(redis,keys,stable,true);
    if(checkpoint.cursor!==checkpoint.head)throw new Error("Label replay projection is not current");
    const cursor=options.cursor??checkpoint.head;
    if(cursor>checkpoint.head)throw new LabelReplayCursorAheadError();
    const session=new LabelReplaySession(redis,keys,stable,cursor,checkpoint.head,deadline,options.signal);
    session.assertOpen();
    return session;
  }
  get cursor(){return this.position;}
  private assertOpen(){
    if(this.closed||this.signal?.aborted||performance.now()>=this.expiresAt){
      this.close();
      throw new Error("Label replay session closed or expired");
    }
  }
  async next(limit=MAX_PAGE):Promise<LabelReplayDelivery>{
    this.assertOpen();
    if(!Number.isSafeInteger(limit)||limit<1||limit>MAX_PAGE)throw new Error("Invalid label replay page size");
    if(this.busy||this.pending)throw new Error("Label replay page already outstanding");
    this.busy=true;
    try{
      const from=this.position;
      const phase=from<this.boundary?"history":"live";
      const size=phase==="history"?Math.min(limit,this.boundary-from):limit;
      const page=phase==="history"?
        await readIndexedLabelBackfill(this.redis,this.keys,this.authority,from,size,true):
        await readVerifiedLabelLivePage(this.redis,this.keys,this.authority,from,size,true);
      this.assertOpen();
      if(page.cursor<from||page.cursor>from+size||page.head<this.boundary||
        (phase==="history"&&page.cursor!==from+size)||
        (phase==="live"&&page.events.length!==page.cursor-from))
        throw new Error("Contradictory label replay page");
      let prior=from;
      for(const event of page.events){
        if(event.seq<=prior||event.seq>page.cursor|| (phase==="live"&&event.seq!==prior+1))
          throw new Error("Noncontiguous verified live or historical label page");
        prior=event.seq;
      }
      const delivery=Object.freeze({phase,cursor:page.cursor,head:page.head,
        events:Object.freeze(page.events.map(e=>Object.freeze({seq:e.seq,frame:e.frame})))});
      this.pending=delivery;
      return delivery;
    }catch(error){
      // Ordinary projection lag is not a broken stream: retain the exact
      // position but never emit unverified or stale frames. All other
      // failures, including authority closure, remain terminal.
      if(!(error instanceof LabelProjectionLagError))this.close();
      throw error;
    }finally{this.busy=false;}
  }
  /** Recheck active generation and history head after asynchronous
   * visibility admission, before the page's first socket send. A newly
   * published retraction invalidates an unsent history page; reread from
   * the same position. No atomic guarantee across the network send itself.
   */
  async validatePending(delivery:LabelReplayDelivery){
    this.assertOpen();
    if(this.busy||!this.pending||delivery!==this.pending){this.close();throw Error("Unknown label delivery");}
    this.busy=true;
    try{
      const checkpoint=await readLabelNegationCheckpoint(this.redis,this.keys,this.authority,true);
      this.assertOpen();
      if(checkpoint.head<delivery.head||checkpoint.cursor<delivery.cursor)
        throw Error("Label projection regressed after verified read");
      if(delivery.phase==="history"&&(checkpoint.head!==delivery.head||checkpoint.cursor!==checkpoint.head)){
        this.pending=null;
        throw new LabelProjectionLagError();
      }
    }catch(error){if(!(error instanceof LabelProjectionLagError))this.close();throw error;}
    finally{this.busy=false;}
  }
  acknowledge(delivery:LabelReplayDelivery){
    this.assertOpen();
    if(!this.pending||delivery!==this.pending){
      this.close();
      throw new Error("Unknown label replay delivery acknowledgement");
    }
    this.position=this.pending.cursor;
    this.pending=null;
  }
  close(){this.closed=true;this.pending=null;}
}
