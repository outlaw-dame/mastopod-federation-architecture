/** Inactive fixture-only state proof. No production worker, queue or route
 * imports this module. Actual broker acknowledgement is required to call the
 * recorded assertion; a fixture-supplied boolean is never runtime authority.
 */
import type {OutboxIntent} from "../../queue/sidecar-redis-queue.js";
import {deriveDisposableManagedOutboxBinding,type DisposableManagedSourceBinding} from "../../queue/managed-outbox-admission-proof.js";
import type {StreamEvalClient} from "../../queue/redis-stream-retention.js";

const FENCE=String.raw`
local function ready()
  local state,stream=KEYS[1],KEYS[2]
  if redis.call('HEXISTS',state,'ordinaryLaneClaim')==1 or
    redis.call('HGET',state,'managedBindingDigest')~=ARGV[1] or redis.call('HGET',state,'managedRawSha')~=ARGV[2] or
    redis.call('HGET',state,'managedSourcePublished')~=ARGV[3] or redis.call('HGET',state,'managedPhase')~='ready' or
    redis.call('HGET',state,'managedMessageId')~=ARGV[4] or #redis.call('XRANGE',stream,ARGV[4],ARGV[4],'COUNT',1)~=1 then return nil end
  local pending=redis.call('XPENDING',stream,ARGV[5],ARGV[4],ARGV[4],1)
  if #pending~=1 or pending[1][2]~=ARGV[6] then return nil end
  local now=redis.call('TIME')
  local millis=tonumber(now[1])*1000+math.floor(tonumber(now[2])/1000)
  if millis-tonumber(ARGV[7])>172800000 or tonumber(ARGV[7])>millis+1000 then return nil end
  if redis.call('HEXISTS',state,'completedAt')==1 or redis.call('HEXISTS',state,'outboundEnqueuedAt')==1 then return nil end
  local published=redis.call('HGET',state,'eventLogPublishedAt')
  local digest=redis.call('HGET',state,'managedEventDigest')
  if published and digest==ARGV[1] then return {'published',millis} end
  if published or digest then return nil end
  return {'ready',millis}
end
`;
const READ=FENCE+"return ready() or false";
const MARK=FENCE+String.raw`
local current=ready()
if not current then return 0 end
if current[1]=='published' then return 1 end
redis.call('HSET',KEYS[1],'managedEventDigest',ARGV[1],'eventLogPublishedAt',string.format('%.0f',current[2]))
return 1
`;
const COMPLETE=FENCE+String.raw`
if redis.call('HGET',KEYS[1],'managedPhase')=='completed' then
  if redis.call('HGET',KEYS[1],'managedCompletedDigest')==ARGV[1] and redis.call('HGET',KEYS[1],'managedCompletionKind')=='observed-zero-target' and
    redis.call('HGET',KEYS[1],'managedRawSha')==ARGV[2] and redis.call('HGET',KEYS[1],'managedSourcePublished')==ARGV[3] and
    redis.call('HGET',KEYS[1],'managedEventDigest')==ARGV[1] and redis.call('HGET',KEYS[1],'eventLogPublishedAt') and
    redis.call('HGET',KEYS[1],'outboundEnqueuedAt') and redis.call('HGET',KEYS[1],'jobCount')=='0' and redis.call('HGET',KEYS[1],'completedAt') then return 1 end
  return 0
end
local current=ready()
if not current or current[1]~='published' then return 0 end
local now=string.format('%.0f',current[2])
redis.call('HSET',KEYS[1],'managedPhase','completed','managedCompletedDigest',ARGV[1],'managedCompletionKind','observed-zero-target',
  'outboundEnqueuedAt',now,'jobCount','0','completedAt',now)
redis.call('XACK',KEYS[2],ARGV[5],ARGV[4])
redis.call('XDEL',KEYS[2],ARGV[4])
return 1
`;
export class DisposableManagedZeroTargetEventMarker {
  constructor(private readonly redis:StreamEvalClient,private readonly stream:string,private readonly group:string,private readonly consumer:string){}
  private async transition(script:string,messageId:string,intent:OutboxIntent,source:DisposableManagedSourceBinding){
    if(process.env["NODE_ENV"]!=="development"||process.env["MANAGED_EVENT_MARKER_DISPOSABLE"]!=="confirmed")throw new Error("Disposable event proof only");
    const {bindingDigest,rawSha}=deriveDisposableManagedOutboxBinding(intent,source);
    const activity=JSON.parse(intent.activity);
    if(intent.targets.length!==0||intent.bridgeHints||intent.meta?.isPublicActivity!==true||intent.meta?.visibility!=="public"||
      activity.type!=="Create"||activity.actor!==intent.actorUri||activity.object?.attributedTo!==intent.actorUri||
      activity.to!=="https://www.w3.org/ns/activitystreams#Public")throw new Error("Fixture only exact public authored zero-target Create");
    return this.redis.eval(script,{keys:["ap:outbox-intent:state:"+intent.intentId,this.stream],
      arguments:[bindingDigest,rawSha,source.sourcePublished,messageId,this.group,this.consumer,String(intent.createdAt)]});
  }
  async fence(messageId:string,intent:OutboxIntent,source:DisposableManagedSourceBinding){
    const value=await this.transition(READ,messageId,intent,source);
    return Array.isArray(value)&&(value[0]==="ready"||value[0]==="published")?value[0]:null;
  }
  /** Kept private to the hosted fixture call site after real producer ACK. */
  async markAfterActualBrokerAck(messageId:string,intent:OutboxIntent,source:DisposableManagedSourceBinding){
    return await this.transition(MARK,messageId,intent,source)===1;
  }
  async completeObservedZero(messageId:string,intent:OutboxIntent,source:DisposableManagedSourceBinding){
    return await this.transition(COMPLETE,messageId,intent,source)===1;
  }
}
