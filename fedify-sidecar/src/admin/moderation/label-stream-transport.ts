import type {IncomingMessage,Server} from "node:http";
import type {Duplex} from "node:stream";
import {setTimeout as delay} from "node:timers/promises";
import {WebSocket,WebSocketServer} from "ws";
import * as dagCbor from "@ipld/dag-cbor";
import {LabelReplayCursorAheadError,type LabelReplaySession,type LabelReplayDelivery} from "./label-replay-session.js";
import {LabelProjectionLagError} from "./label-negation-index.js";

export const LABEL_SUBSCRIPTION_PATH="/xrpc/com.atproto.label.subscribeLabels";
type DeliveryEvent=LabelReplayDelivery["events"][number];
type Admission={
  session:LabelReplaySession;
  /** Must independently admit each exact signed frame for this subscriber.
   * A denied frame closes the stream, not a silently skipped sequence. */
  mayDeliver:(event:DeliveryEvent,signal:AbortSignal)=>Promise<boolean>;
};
type Options={
  // Required capability/visibility admission. No default allow. This
  // adapter is NOT mounted by runtime integration; tests use a disposable
  // explicitly public fixture namespace only.
  admit:(req:IncomingMessage,cursor:number|undefined,signal:AbortSignal)=>Promise<Admission|null>;
  maxConnections?:number;maxPerPeer?:number;leaseMs?:number;idlePollMs?:number;sendTimeoutMs?:number;
};
function bounded(value:number|undefined,fallback:number,min:number,max:number){
  const n=value??fallback;
  if(!Number.isSafeInteger(n)||n<min||n>max)throw Error("Invalid label transport limit");
  return n;
}
function cursorOf(raw:string):number|undefined{
  // Parse only origin-form path, never attacker-selected Host or a URL
  // containing encoded path aliases. Require canonical decimal cursor.
  if(raw.length>256||raw.includes("#")||!(raw===LABEL_SUBSCRIPTION_PATH||raw.startsWith(LABEL_SUBSCRIPTION_PATH+"?")))
    throw Error("Invalid label subscription target");
  if(raw===LABEL_SUBSCRIPTION_PATH)return undefined;
  const query=raw.slice(LABEL_SUBSCRIPTION_PATH.length+1);
  const match=/^cursor=(0|[1-9][0-9]{0,15})$/u.exec(query);
  if(!match||!Number.isSafeInteger(Number(match[1])))throw Error("Invalid label subscription cursor");
  return Number(match[1]);
}
function reject(socket:Duplex,status:400|403|405|429|503,error:string){
  const reason={400:"Bad Request",403:"Forbidden",405:"Method Not Allowed",429:"Too Many Requests",503:"Service Unavailable"}[status];
  const body=JSON.stringify({error});
  if(!socket.destroyed)socket.end("HTTP/1.1 "+status+" "+reason+"\r\nConnection: close\r\nContent-Type: application/json\r\n"+
    (status===429||status===503?"Retry-After: 2\r\n":"")+"Content-Length: "+Buffer.byteLength(body)+"\r\n\r\n"+body);
}
function send(ws:WebSocket,data:Uint8Array,signal:AbortSignal,ms:number):Promise<void>{
  signal.throwIfAborted();
  if(data.byteLength>16*1024||ws.readyState!==WebSocket.OPEN||ws.bufferedAmount+data.byteLength>64*1024)
    return Promise.reject(Error("Label stream send backpressure"));
  return new Promise((resolve,reject)=>{
    const settle=(error?:unknown)=>{
      if(done)return;done=true;clearTimeout(timer);signal.removeEventListener("abort",abort);
      if(error)reject(error);else resolve();
    };
    let done=false;
    const abort=()=>settle(signal.reason??Error("Label stream aborted"));
    const timer=setTimeout(()=>settle(Error("Label stream send deadline")),ms);
    signal.addEventListener("abort",abort,{once:true});
    try{ws.send(data,{binary:true,compress:false},error=>settle(error));}
    catch(error){settle(error);}
  });
}
function streamError(error:string){
  return Buffer.concat([dagCbor.encode({op:-1}),dagCbor.encode({error})]);
}

/** Bounded local WebSocket adapter for an independently admitted label
 * namespace. No global registration, no implicit public content policy,
 * no trusted forwarded IP header. TLS/proxy, distributed rate limiting,
 * public visibility authority and projection worker are deployment gates.
 */
export function attachVerifiedLabelTransport(server:Server,options:Options){
  const max=bounded(options.maxConnections,32,1,256),perPeer=bounded(options.maxPerPeer,4,1,max);
  const leaseMs=bounded(options.leaseMs,60_000,100,60_000),poll=bounded(options.idlePollMs,1000,100,5000);
  const sendMs=bounded(options.sendTimeoutMs,2000,100,5000);
  const wss=new WebSocketServer({noServer:true,clientTracking:false,maxPayload:1024,perMessageDeflate:false});
  const active=new Map<Duplex,AbortController>(),peers=new Map<string,number>();
  let stopped=false;
  const upgrade=(req:IncomingMessage,socket:Duplex,head:Buffer)=>{
    const raw=req.url??"";
    if(raw.split("?")[0]!==LABEL_SUBSCRIPTION_PATH)return;
    if(stopped){reject(socket,503,"ServiceUnavailable");return;}
    if(req.method!=="GET"){reject(socket,405,"MethodNotAllowed");return;}
    let cursor:number|undefined;
    try{cursor=cursorOf(raw);}catch{reject(socket,400,"InvalidRequest");return;}
    // Peer only: untrusted X-Forwarded-For cannot create extra capacity.
    const peer=req.socket.remoteAddress??"unknown";
    if(active.size>=max){reject(socket,503,"ServiceUnavailable");return;}
    if((peers.get(peer)??0)>=perPeer){reject(socket,429,"RateLimitExceeded");return;}
    const control=new AbortController(),signal=control.signal;
    active.set(socket,control);peers.set(peer,(peers.get(peer)??0)+1);
    const abort=()=>control.abort(Error("Label stream disconnected"));
    const expiry=setTimeout(()=>{abort();socket.destroy();},leaseMs);
    socket.once("close",abort);socket.on("error",abort);
    let finished=false,admission:Admission|null=null,ws:WebSocket|undefined;
    const release=()=>{
      if(finished)return;finished=true;
      clearTimeout(expiry);admission?.session.close();abort();
      socket.removeListener("close",abort);socket.removeListener("error",abort);
      active.delete(socket);
      const left=(peers.get(peer)??1)-1;if(left>0)peers.set(peer,left);else peers.delete(peer);
      if(!socket.destroyed)socket.destroy();
    };
    // Capacity remains reserved even if a dependency ignores cancellation,
    // until its admission/page operation settles; never spawn unlimited
    // detached timed-out operations. The expiry still closes the socket.
    const run=async()=>{
      try{
        // Upgrade before stream errors, per ATProto. No frame is sent
        // until the independent admission callback succeeds.
        ws=await new Promise<WebSocket>((resolve,rejectUpgrade)=>{
          const closed=()=>rejectUpgrade(Error("Label upgrade closed"));
          socket.once("close",closed);
          try{wss.handleUpgrade(req,socket,head,s=>{socket.removeListener("close",closed);resolve(s);});}
          catch(error){socket.removeListener("close",closed);rejectUpgrade(error);}
        });
        ws.on("error",abort);ws.once("close",abort);
        signal.throwIfAborted();
        try{admission=await options.admit(req,cursor,signal);}
        catch(error){
          if(error instanceof LabelReplayCursorAheadError){
            await send(ws,streamError("FutureCursor"),signal,sendMs);
            // Flush the protocol error before closing the underlying socket.
            await gracefulClose(ws,signal);return;
          }
          throw error;
        }
        signal.throwIfAborted();
        if(!admission){await send(ws,streamError("Forbidden"),signal,sendMs);await gracefulClose(ws,signal);return;}
        for(;;){
          signal.throwIfAborted();
          const before=admission.session.cursor;
          let page:LabelReplayDelivery;
          try{
            page=await admission.session.next(32);
            signal.throwIfAborted();
            // Validate the complete page before transmitting any of it.
            for(const event of page.events){
              if(await admission.mayDeliver(event,signal)!==true)throw Error("Label visibility not admitted");
              signal.throwIfAborted();
            }
            await admission.session.validatePending(page);
          }catch(error){
            if(!(error instanceof LabelProjectionLagError))throw error;
            // Same cursor, bounded lease, no busy retry or partial output.
            await delay(poll,undefined,{signal});
            continue;
          }
          for(const event of page.events)await send(ws,event.frame,signal,sendMs);
          signal.throwIfAborted();
          admission.session.acknowledge(page);
          // Only idle pages wait; an empty but consumed history page
          // advances immediately. Bound local read work per connection.
          if(page.cursor===before)await delay(poll,undefined,{signal});
          else await delay(1,undefined,{signal});
        }
      }catch{ /* Refuse all uncertain deliveries; no cursor checkpoint. */ }
      finally{release();}
    };
    void run();
  };
  server.on("upgrade",upgrade);
  return {
    get connections(){return active.size;},
    close(){
      if(stopped)return;stopped=true;server.removeListener("upgrade",upgrade);
      for(const [socket,control] of active){control.abort(Error("Label transport stopped"));socket.destroy();}
      wss.close();
    }
  };
}
async function gracefulClose(ws:WebSocket,signal:AbortSignal){
  if(ws.readyState!==WebSocket.OPEN)return;
  await new Promise<void>(resolve=>{
    const finish=()=>{clearTimeout(timer);ws.removeListener("close",finish);signal.removeEventListener("abort",finish);resolve();};
    const timer=setTimeout(finish,250);
    ws.once("close",finish);signal.addEventListener("abort",finish,{once:true});
    ws.close(1000);
  });
}
