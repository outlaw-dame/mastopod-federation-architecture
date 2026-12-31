// Disposable fixture process: actual Memory route and PostgreSQL; no app background jobs.
import assert from 'node:assert/strict'
import Elysia from 'elysia'
import { eq } from 'drizzle-orm'
import apBridgeWebhookPlugin from '../src/routes/apBridgeWebhook'
import { db } from '../src/db/client'
import { apObjectResolution as jobs, apRemotePosts } from '../src/db/atBridgeSchema'
import { resolvePendingSubjects } from '../src/services/ApRemoteIngestionService'

assert.equal(process.env.CI,'true')
assert.equal(process.env.PAPEL_WITHDRAWAL_PROOF,'confirmed')
assert.equal(process.env.DB_URL,'postgres://postgres:localpassword@127.0.0.1:5432/memory')
assert.equal(process.env.AP_BRIDGE_SECRET,'s'.repeat(48))
const target='https://receipt-proof.example/notes/withdraw'
const author='https://receipt-proof.example/users/alice'
const foreign='https://receipt-proof.example/notes/foreign'
const privateNeighbor='https://receipt-proof.example/notes/private'
const unaffected='https://receipt-proof.example/notes/unaffected'
const known=[target,foreign,privateNeighbor,unaffected]
const now=new Date()
await db.insert(apRemotePosts).values([
  {objectUri:target,authorWebId:author,authorName:'fixture',content:'withdrawal fixture only',createdAt:now,isPublic:true},
  {objectUri:foreign,authorWebId:'https://elsewhere.example/users/remote',authorName:'fixture',content:'',createdAt:now,isPublic:false,deletedAt:now},
  {objectUri:privateNeighbor,authorWebId:author,authorName:'fixture',content:'private fixture only',createdAt:now,isPublic:false},
  {objectUri:unaffected,authorWebId:author,authorName:'fixture',content:'unaffected fixture only',createdAt:now,isPublic:true},
])
let originReads=0
const app=new Elysia().use(apBridgeWebhookPlugin)
  .get('/proof/origin',({set})=>{originReads++;set.status=410;return ''})
  .get('/proof/state',async()=>{
    const data=[]
    for(const uri of known){
      const [post]=await db.select({author:apRemotePosts.authorWebId,deletedAt:apRemotePosts.deletedAt,content:apRemotePosts.content,isPublic:apRemotePosts.isPublic}).from(apRemotePosts).where(eq(apRemotePosts.objectUri,uri))
      assert(post)
      const pending=await db.select().from(jobs).where(eq(jobs.objectUri,uri))
      data.push({uri,...post,jobCount:pending.length})
    }
    return {data,originReads,allJobs:(await db.select().from(jobs)).length}
  })
  .post('/proof/resolve', async()=>{
    const processed=await resolvePendingSubjects(async uri=>{
      assert.equal(uri,target,'fixture must not resolve unrelated work')
      // An actual local HTTP 410; this maps the reserved fixture URL at the existing
      // signed-origin-fetch test seam. Production DNS/SSRF/signature path is unchanged.
      const response=await fetch('http://127.0.0.1:18794/proof/origin')
      assert.equal(response.status,410)
      return {finalUrl:uri,response}
    })
    return {processed,originReads}
  })
  .listen({hostname:'127.0.0.1',port:18794})
console.log('Memory exact route + fixture ready at loopback port 18794')
