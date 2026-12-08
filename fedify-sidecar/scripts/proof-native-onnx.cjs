'use strict';
// This tiny in-memory Identity graph proves the native CPU execution path.
// No model download, user data, network access or external service required.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {onnx} = require('onnx-proto');
const ort = require('onnxruntime-node');
async function main() {
  const shape = {dim:[{dimValue:2}]};
  const value = name => ({name,type:{tensorType:{elemType:1,shape}}});
  const model = onnx.ModelProto.encode({
    irVersion:8,producerName:'papel-native-proof',opsetImport:[{domain:'',version:13}],
    graph:{name:'identity-proof',node:[{input:['input'],output:['output'],opType:'Identity'}],input:[value('input')],output:[value('output')]}
  }).finish();
  const session = await ort.InferenceSession.create(model,{executionProviders:['cpu'],intraOpNumThreads:1,interOpNumThreads:1});
  const output = await session.run({input:new ort.Tensor('float32',Float32Array.from([1.25,-3.5]),[2])});
  assert.deepEqual(Array.from(output.output.data),[1.25,-3.5]);
  await session.release?.();
  await import('@xenova/transformers');
  for(const p of ['node_modules/protobufjs/cli','node_modules/.bin/pbjs','node_modules/.bin/pbts','/usr/local/lib/node_modules/npm','/usr/local/bin/npm']) assert.equal(fs.existsSync(p),false,p);
  assert.notEqual(process.getuid(),0);
  assert.equal(fs.existsSync('/usr/local/lib/node_modules/corepack'),false);
  assert.equal(fs.existsSync('/usr/local/bin/corepack'),false);
  const cache=process.env.HF_CACHE_DIR;
  assert.equal(cache,'/var/cache/papel/embeddings');
  const dir=fs.mkdtempSync(path.join(cache,'native-proof-'));
  try {
    const file=path.join(dir,'write-probe');
    fs.writeFileSync(file,'ok',{flag:'wx',mode:0o600});
    assert.equal(fs.readFileSync(file,'utf8'),'ok');
    assert.equal(fs.statSync(dir).uid,process.getuid());
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
  console.log('Native ONNX CPU inference and transformer import verified');
}
main().catch(e=>{console.error(e);process.exitCode=1});
