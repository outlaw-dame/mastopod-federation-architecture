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
let middle = false
const passed: Buffer[] = []
const posted: unknown[] = []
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
    if (pathname === '/posted') return Response.json(posted)
    if (pathname === '/v1/posts' && request.method === 'POST') {
      posted.push(await request.json())
      return Response.json({ uri: 'https://pod.example/a/1', id: '1' }, { headers: cors })
    }
    return Response.json({ error: { code: 'NOT_FOUND', message: 'Not here' } }, { status: 404, headers: cors })
  },
})
console.log('relay up')
