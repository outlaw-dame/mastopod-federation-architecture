// Bounded, one-shot staging-only copy. Run from the built Fedify image's /app.
// Never cut over application clients here; never delete data or reset source offsets.
import kafkaJs from "kafkajs";
import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
const { Kafka, logLevel } = kafkaJs;
const { ensureRedpandaCompressionCodec } = await import(pathToFileURL(resolve("dist/streams/kafka-compression.js")).href);
const compression = ensureRedpandaCompressionCodec("zstd");
const SRC = "redpanda.railway.internal:9092";
const DST = "redpanda-modern.railway.internal:9092";
const POST_FENCE = process.env.MIGRATION_POST_FENCE === "1";
const VERIFY_ONLY = POST_FENCE || process.env.MIGRATION_VERIFY_ONLY === "1";
const ENABLE_VERIFIED_RAW = process.env.MIGRATION_ENABLE_VERIFIED_EXTERNAL_FIREHOSE === "1";
const MAX_RECORDS = 5000;
const MAX_BYTES = 48 * 1024 * 1024;
const id = "staging-migration-" + randomUUID();
const hardDeadline = setTimeout(() => { console.error("MIGRATION_DEADLINE"); process.exit(1); }, 180000);
hardDeadline.unref();
function check(ok, message) { if (!ok) throw new Error(message); }
function kafka(broker) {
  return new Kafka({clientId:id, brokers:[broker], connectionTimeout:5000, requestTimeout:10000, retry:{retries:2}, logLevel:logLevel.NOTHING});
}
const source = kafka(SRC), target = kafka(DST);
const sa = source.admin(), ta = target.admin();
const key = (t,p) => JSON.stringify([t,p]);
const order = (a,b) => a.topic.localeCompare(b.topic) || a.partition-b.partition;
const equal = (a,b) => JSON.stringify(a) === JSON.stringify(b);
const userTopics = async a => (await a.listTopics()).filter(t=>!t.startsWith("__")).sort();
async function snapshot(a, topics) {
  const result = [];
  for (const topic of topics) {
    for (const o of await a.fetchTopicOffsets(topic)) {
      check(o.low === "0" && /^\d+$/.test(o.high), "non-zero start or invalid high offset: "+topic);
      const high = Number(o.high);
      check(Number.isSafeInteger(high) && high >= 0 && high <= MAX_RECORDS, "offset exceeds bounded migration envelope");
      result.push({topic,partition:o.partition,high});
    }
  }
  return result.sort(order);
}
function count(rows) { return rows.reduce((n,o)=>n+o.high,0); }
function base64(value) { return value == null ? null : Buffer.from(value).toString("base64"); }
function encoded(record) {
  const headers=Object.entries(record.headers??{}).sort(([a],[b])=>a.localeCompare(b))
    .map(([name,value])=>[name,Array.isArray(value)?value.map(base64):[base64(value)]]);
  return JSON.stringify([record.timestamp,base64(record.key),base64(record.value),headers])+"\n";
}
async function capture(k, rows, label) {
  const records = new Map(rows.map(o=>[key(o.topic,o.partition),[]]));
  const expected = new Map(rows.map(o=>[key(o.topic,o.partition),o.high]));
  const topics = [...new Set(rows.filter(o=>o.high>0).map(o=>o.topic))];
  const total = count(rows);
  check(total<=MAX_RECORDS,"too many records");
  if(!total)return records;
  let seen=0, bytes=0, failure;
  const consumer=k.consumer({groupId:id+"-"+label, allowAutoTopicCreation:false, maxBytes:16*1024*1024, maxBytesPerPartition:10*1024*1024});
  consumer.on(consumer.events.CRASH,()=>{failure=new Error(label+" consumer crashed");});
  await consumer.connect();
  try {
    await consumer.subscribe({topics,fromBeginning:true});
    await consumer.run({autoCommit:false, eachMessage:async({topic,partition,message})=>{
      if(failure)return;
      const k=key(topic,partition), limit=expected.get(k), list=records.get(k);
      if(limit===undefined||!list){failure=new Error("unexpected topic partition");return;}
      const n=Number(message.offset);
      if(n>=limit)return; // source snapshot end; stability is checked separately
      if(n!==list.length){failure=new Error(label+" non-contiguous offset");return;}
      const record={key:message.key,value:message.value,headers:message.headers,timestamp:message.timestamp};
      bytes+=Buffer.byteLength(encoded(record));
      if(bytes>MAX_BYTES){failure=new Error("bounded capture bytes exceeded");return;}
      list.push(record); seen++;
    }});
    const deadline=Date.now()+45000;
    while(seen<total&&!failure&&Date.now()<deadline)await new Promise(r=>setTimeout(r,50));
    check(!failure,failure?.message??"consumer failed");
    check(seen===total,label+" snapshot incomplete: "+seen+"/"+total);
    return records;
  } finally { await consumer.disconnect(); }
}
function digest(records, rows) {
  const hash=createHash("sha256");
  for(const row of rows) {
    hash.update(JSON.stringify(row)+"\n");
    for(const record of records.get(key(row.topic,row.partition)))hash.update(encoded(record));
  }
  return hash.digest("hex");
}
async function readCommitted(a, groups, topics) {
  const results=[];
  for(const group of groups.sort()) {
    const offsets=await a.fetchOffsets({groupId:group,topics,resolveOffsets:false});
    for(const topic of offsets) {
      const partitions=topic.partitions.filter(p=>p.offset!=="-1").map(p=>({partition:p.partition,offset:p.offset})).sort((a,b)=>a.partition-b.partition);
      if(partitions.length)results.push({group,topic:topic.topic,partitions});
    }
  }
  return results.sort((a,b)=>a.group.localeCompare(b.group)||a.topic.localeCompare(b.topic));
}
async function verifyFence(topics) {
  const res=await fetch("http://redpanda.railway.internal:9644/v1/cluster_config",{signal:AbortSignal.timeout(5000)});
  check(res.ok,"legacy fence configuration unavailable");
  const conf=await res.json();
  check(conf.auto_create_topics_enabled===false && Array.isArray(conf.kafka_noproduce_topics) && topics.every(t=>conf.kafka_noproduce_topics.includes(t)),"legacy write fence missing");
}
function verifyDestinationPrefix(before, after) {
  check(before.length===after.length,"destination partition inventory mismatch");
  for(let i=0;i<before.length;i++){
    const a=before[i], b=after[i];
    check(a.topic===b.topic && a.partition===b.partition && b.high>=a.high,"destination missing source offset range");
  }
}
function verifyCheckpointFloor(expected, actual, highs) {
  for(const entry of expected) for(const p of entry.partitions){
    const found=actual.find(x=>x.group===entry.group&&x.topic===entry.topic)?.partitions.find(x=>x.partition===p.partition);
    const high=highs.find(x=>x.topic===entry.topic&&x.partition===p.partition)?.high;
    check(found && /^\d+$/.test(found.offset) && BigInt(found.offset)>=BigInt(p.offset) && high!==undefined && BigInt(found.offset)<=BigInt(high),"destination checkpoint missing, regressed or beyond log");
  }
}
async function main(){
  await sa.connect(); await ta.connect();
  try {
    const topics=await userTopics(sa);
    check(topics.length>0&&topics.length<=64,"unexpected source topic count");
    if(POST_FENCE)await verifyFence(topics);
    const targetTopics=await userTopics(ta);
    check(VERIFY_ONLY?equal(topics,targetTopics):targetTopics.length===0,"destination topic inventory incompatible with requested mode");
    const before=await snapshot(sa,topics);
    check(count(before)<=MAX_RECORDS,"source exceeds bounded migration envelope");
    const groups=(await sa.listGroups()).groups.map(g=>g.groupId).filter(g=>!g.startsWith("staging-migration-")).sort();
    const configs=await sa.describeConfigs({resources:topics.map(name=>({type:2,name,configNames:["cleanup.policy","retention.ms","compression.type","max.message.bytes","min.insync.replicas","delete.retention.ms","min.cleanable.dirty.ratio","retention.bytes","segment.bytes","segment.ms","message.timestamp.type"]}))});
    const sourceConfig=new Map(configs.resources.map(c=>[c.resourceName,c.configEntries]));
    const plans=topics.map(topic=>{
      const values=new Map((sourceConfig.get(topic)??[]).filter(c=>typeof c.configValue==="string").map(c=>[c.configName,c.configValue]));
      for(const required of ["cleanup.policy","retention.ms","compression.type","max.message.bytes"])check(values.has(required),"missing source topic config "+topic+"/"+required);
      values.set("min.insync.replicas","1");
      // Retain all original settings except durability (destination cluster default
      // disabled) and the existing verified external AT Sync raw-frame contract.
      if(topic==="at.firehose.raw.v1" && ENABLE_VERIFIED_RAW) values.set("max.message.bytes",String(Math.max(Number(values.get("max.message.bytes")),9*1024*1024)));
      return {topic,numPartitions:before.filter(o=>o.topic===topic).length,replicationFactor:1,configEntries:[...values].map(([name,value])=>({name,value}))};
    });
    const oldRecords=await capture(source,before,"source");
    check(equal(before,await snapshot(sa,topics))&&equal(topics,await userTopics(sa)),"source advanced during capture");
    const checkpoints=await readCommitted(sa,groups,topics);
    for(const entry of checkpoints)for(const p of entry.partitions){
      const high=before.find(o=>o.topic===entry.topic&&o.partition===p.partition)?.high;
      check(/^\d+$/.test(p.offset)&&high!==undefined&&Number(p.offset)<=high,"source checkpoint outside copied log");
    }
    if(!VERIFY_ONLY){
    await ta.createTopics({waitForLeaders:true,topics:plans});
    check(equal(topics,await userTopics(ta)),"destination topic inventory mismatch");
    const producer=target.producer({allowAutoTopicCreation:false,idempotent:true,maxInFlightRequests:1,retry:{retries:5}});
    await producer.connect();
    try {
      for(const row of before){
        const messages=oldRecords.get(key(row.topic,row.partition));
        for(let i=0;i<messages.length;i+=8){
          const slice=messages.slice(i,i+8);
          const sent=await producer.send({topic:row.topic,acks:-1,compression,messages:slice.map(m=>({...m,partition:row.partition}))});
          check(sent.length===1&&sent[0].partition===row.partition&&sent[0].baseOffset===String(i),"destination append offset mismatch");
        }
      }
    } finally { await producer.disconnect(); }
    }
    const destinationHighs=await snapshot(ta,topics);
    if(POST_FENCE)verifyDestinationPrefix(before,destinationHighs);
    else check(equal(before,destinationHighs),"destination high watermark mismatch");
    const newRecords=await capture(target,before,"destination");
    const sourceDigest=digest(oldRecords,before),targetDigest=digest(newRecords,before);
    check(sourceDigest===targetDigest,"record digest mismatch");
    check(equal(before,await snapshot(sa,topics))&&equal(topics,await userTopics(sa)),"source advanced during copy; do not cut over");
    check(equal(checkpoints,await readCommitted(sa,groups,topics)),"source checkpoints advanced; do not cut over");
    if(!VERIFY_ONLY)for(const entry of checkpoints)await ta.setOffsets({groupId:entry.group,topic:entry.topic,partitions:entry.partitions});
    const destinationCheckpoints=await readCommitted(ta,groups,topics);
    if(POST_FENCE)verifyCheckpointFloor(checkpoints,destinationCheckpoints,await snapshot(ta,topics));
    else check(equal(checkpoints,destinationCheckpoints),"destination committed offsets mismatch");
    check(equal(before,await snapshot(sa,topics))&&equal(checkpoints,await readCommitted(sa,groups,topics)),"source changed after checkpoint copy; do not cut over");
    const actual=await ta.describeConfigs({resources:plans.map(p=>({type:2,name:p.topic,configNames:[...p.configEntries.map(c=>c.name),"write.caching"]}))});
    const metadata=await ta.fetchTopicMetadata({topics});
    for(const t of metadata.topics)check(t.partitions.every(p=>p.replicas.length===1),"unexpected destination replica count");
    const res=await fetch("http://redpanda-modern.railway.internal:9644/v1/cluster_config",{signal:AbortSignal.timeout(5000)});
    check(res.ok,"destination cluster config unavailable");
    const clusterConfig=await res.json();
    check(clusterConfig.write_caching_default==="disabled"&&clusterConfig.auto_create_topics_enabled===false,"destination durability or topic governance config mismatch");
    let rawTopicMaxMessageBytes;
    for(const plan of plans){
      const observed=new Map(actual.resources.find(r=>r.resourceName===plan.topic)?.configEntries.map(c=>[c.configName,c.configValue])??[]);
      // Redpanda acknowledges a majority for acks=all; min.insync.replicas
      // is not an enforced Redpanda setting and can be omitted from DescribeConfigs.
      // Require the actual RF1 metadata and disabled write cache instead.
      for(const c of plan.configEntries){
        if(c.name==="min.insync.replicas"&&c.value==="1"&&!observed.get(c.name))continue;
        if(POST_FENCE && plan.topic==="at.firehose.raw.v1" && c.name==="max.message.bytes"){
          const actual=Number(observed.get(c.name)), minimum=Number(c.value);
          check(Number.isSafeInteger(actual)&&actual>=minimum&&actual<=Math.max(minimum,9*1024*1024),"unexpected raw topic message limit");
          rawTopicMaxMessageBytes=actual;
          continue;
        }
        check(observed.get(c.name)===c.value,"destination config mismatch: "+plan.topic+"/"+c.name);
      }
      check(["disabled","false"].includes(observed.get("write.caching")),"destination topic write cache not disabled: "+plan.topic);
    }
    if(POST_FENCE){await verifyFence(topics); check(equal(before,await snapshot(sa,topics))&&equal(checkpoints,await readCommitted(sa,groups,topics)),"fenced source changed");}
    console.log("MIGRATION_VERIFIED "+JSON.stringify({postFence:POST_FENCE,rawTopicMaxMessageBytes,destinationRecords:count(destinationHighs),verifyOnly:VERIFY_ONLY,topics:topics.length,partitions:before.length,records:count(before),groups:groups.length,committedPartitions:checkpoints.reduce((n,c)=>n+c.partitions.length,0),sourceDigest,targetDigest,watermarks:before,checkpoints}));
  } finally { await Promise.allSettled([sa.disconnect(),ta.disconnect()]); }
}
try { await main(); } catch(e) { console.error("MIGRATION_FAILED "+e.message); process.exitCode=1; }
finally { clearTimeout(hardDeadline); }
