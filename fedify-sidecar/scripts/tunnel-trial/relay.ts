// The real relay (Memory's services/keyTunnel.ts), with what passes kept so it can be searched for the key and the text.
import { connect } from 'node:net'
import { createServer } from 'node:tls'
import { readFileSync, writeFileSync } from 'node:fs'
import { isTunnelPath, newTunnel, tunnelHandler, tunnelHost, type TunnelData } from '../memory/api/src/services/keyTunnel'

// Someone in the middle with a certificate of their own for the same name.
createServer({ key: readFileSync('mitm.key'), cert: readFileSync('mitm.pem') }, socket => {
  socket.on('data', () => writeFileSync('mitm-read', 'yes'))
  socket.on('error', () => {})
}).listen(9443)
// A LibreTranslate server of someone's own: open languages, and a key for the rest.
Bun.serve({
  port: 8795,
  tls: { key: readFileSync('libre.key', 'utf8'), cert: readFileSync('libre.pem', 'utf8') },
  async fetch(request) {
    const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'Authorization, Content-Type', 'access-control-allow-methods': 'GET, POST' }
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers })
    const { pathname } = new URL(request.url)
    if (pathname === '/languages') return Response.json([{ code: 'es', name: 'Spanish', targets: ['en', 'es'] }, { code: 'en', name: 'English', targets: ['en', 'es'] }], { headers })
    const body = await request.json() as { q: string | string[], api_key?: string }
    if (body.api_key !== 'libre-secret') return Response.json({ error: 'Invalid API key' }, { status: 403, headers })
    if (pathname === '/detect') return Response.json([{ language: 'es', confidence: 90 }], { headers })
    return Response.json({ translatedText: [body.q].flat().map(text => `${text} (en)`) }, { headers })
  },
})
let middle = false
const passed: Buffer[] = []
const posted: unknown[] = []
const heard: string[] = []
Bun.serve<TunnelData>({
  port: 8794,
  websocket: tunnelHandler({
    accountOf: async token => (token === 'session-token' ? 1 : null),
    open: host => {
      const socket = middle ? connect(9443, '127.0.0.1') : connect(443, host)
      const write = socket.write.bind(socket)
      socket.write = ((bytes: Uint8Array) => { passed.push(Buffer.from(bytes)); return write(bytes) }) as typeof socket.write
      return socket
    },
  }),
  async fetch(request, server) {
    const { pathname } = new URL(request.url)
    if (pathname === '/middle') { middle = !middle; return new Response(String(middle)) }
    if (pathname === '/holds') {
      const all = Buffer.concat(passed)
      const words = await request.json() as string[]
      return Response.json({ bytes: all.length, found: words.map(word => all.includes(word)) })
    }
    if (isTunnelPath(pathname)) {
      const host = tunnelHost(pathname)
      if (host && server.upgrade(request, { data: newTunnel(host) })) return
    }
    // The little of Memory's API that the app's own pages need here.
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization, content-type, accept, accept-language', 'access-control-allow-methods': 'GET, POST, PUT, DELETE' }
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors })
    if (pathname === '/heard') return Response.json(heard)
    heard.push(`${request.method} ${request.url} ${JSON.stringify([...request.headers])} ${request.method === 'GET' ? '' : await request.clone().text()}`)
    if (pathname === '/posted') return Response.json(posted)
    if (pathname === '/v1/posts' && request.method === 'POST') {
      posted.push(await request.json())
      return Response.json({ uri: 'https://pod.example/a/1', id: '1' }, { headers: cors })
    }
    return Response.json({ error: { code: 'NOT_FOUND', message: 'Not here' } }, { status: 404, headers: cors })
  },
})
console.log('relay up')
