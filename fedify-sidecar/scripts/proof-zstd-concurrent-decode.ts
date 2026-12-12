/**
 * Disposable process-level resource measurement of native Zstd decoding.
 * Does not simulate Kafka consumer retention, admission or a production SLA.
 * One fresh Node process per concurrency arm; no live broker or secrets.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import kafkaJs from "kafkajs";
import { resolveRedpandaCompression, parseZstdBatchLimit } from "../src/streams/kafka-compression.js";

const concurrency=Number(process.argv[2]);
assert([1,2,4,8].includes(concurrency),"Fixed disposable concurrency arms required");
assert.equal(process.env["NODE_ENV"],"test");
assert.equal(parseZstdBatchLimit(),64*1024*1024);
assert.equal(process.platform,"linux","maxRSS units measured on Linux");
const {CompressionCodecs,CompressionTypes}=kafkaJs;
resolveRedpandaCompression("zstd");
const codec=CompressionCodecs[CompressionTypes.ZSTD]!();
const size=parseZstdBatchLimit();
const sha=(b:Buffer)=>createHash("sha256").update(b).digest("hex");
const frame=async (bytes:number,fill:number)=>{
  const data=Buffer.alloc(bytes,fill);
  return {compressed:await codec.compress({buffer:data} as never),digest:sha(data)};
};
const valid=await frame(size,0x61);
// Warm the decoder without retaining an expanded output buffer in the harness.
assert.equal(sha(await codec.decompress(valid.compressed)),valid.digest);
if (global.gc) global.gc();
const baseline=process.memoryUsage();
const baselinePeak=process.resourceUsage().maxRSS*1024;
const loop=monitorEventLoopDelay({resolution:10});
loop.enable();
let sampledPeak=baseline.rss;
const timer=setInterval(()=>{sampledPeak=Math.max(sampledPeak,process.memoryUsage.rss());},5);
const cpu=process.cpuUsage();
const start=performance.now();
let completed=0;
// Measure only successful decoder work (plus the minimal byte-length check).
// Hashing 64 MiB synchronously per output would dominate main-thread CPU
// and event-loop delay. Capture all metrics before the separate validation.
try {
  for(let wave=0;wave<3;wave++){
    await Promise.all(Array.from({length:concurrency},async()=>{
      const decoded=await codec.decompress(valid.compressed);
      assert.equal(decoded.byteLength,size);
      completed++;
    }));
  }
} finally {clearInterval(timer);loop.disable();}
const elapsed=performance.now()-start;
const used=process.cpuUsage(cpu);
const peak=process.resourceUsage().maxRSS*1024;
const eventLoopP99Ms=loop.percentile(99)/1e6;
assert.equal(completed,concurrency*3);

// Independently validate the same input, concurrency and wave count without
// contaminating any of the captured timing, CPU, RSS or loop-delay metrics.
let validated=0;
for(let wave=0;wave<3;wave++){
  await Promise.all(Array.from({length:concurrency},async()=>{
    const decoded=await codec.decompress(valid.compressed);
    assert.equal(decoded.byteLength,size);
    assert.equal(sha(decoded),valid.digest);
    validated++;
  }));
}
assert.equal(validated,completed);
const mixed=await Promise.allSettled([
  codec.decompress(Buffer.from("not a zstd frame")),
  (async()=>assert.equal(sha(await codec.decompress(valid.compressed)),valid.digest))()
]);
assert.equal(mixed[0]?.status,"rejected");
assert.equal(mixed[1]?.status,"fulfilled");
console.log("ZSTD_CONCURRENT_RESOURCE_PROOF "+JSON.stringify({
  concurrency,waves:3,expandedBytesPerBatch:size,compressedBytes:valid.compressed.byteLength,
  completed,validated,integrityVerified:true,mixedFailureIsolated:true,elapsedMs:elapsed,
  cpuMs:(used.user+used.system)/1000,baselineRssBytes:baseline.rss,
  baselinePeakRssBytes:baselinePeak,sampledPeakRssBytes:sampledPeak,processPeakRssBytes:peak,
  eventLoopP99Ms,node:process.version,
  note:"Fresh process, exact 64MiB output per decode, no returned-buffer retention; measurements exclude separate integrity hashing and mixed-failure pass; process lifetime peak includes warmup; not total Kafka consumer memory."
}));
