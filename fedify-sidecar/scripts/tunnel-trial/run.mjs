import { createServer } from 'node:http'
import { readFileSync, existsSync, rmSync } from 'node:fs'
import { extname, join } from 'node:path'
import * as playwright from 'playwright'
const csp = /Content-Security-Policy "([^"]+)"/.exec(readFileSync('memoryweb/Caddyfile', 'utf8'))[1]
  // This trial has no https.
  .replace("connect-src 'self' https: wss:", "connect-src 'self' https: wss: ws://localhost:8794").replace('; upgrade-insecure-requests', '')
const types = { '.html': 'text/html', '.js': 'text/javascript', '.wasm': 'application/wasm' }
createServer((q, r) => {
  const file = join('memoryweb/dist', q.url === '/' ? 'index.html' : q.url)
  if (!existsSync(file)) return r.writeHead(404).end()
  r.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream', 'content-security-policy': csp }).end(readFileSync(file))
}).listen(4173)
const KEY = process.env.OPENAI_API_KEY
const RUDE = 'You are a pathetic worthless idiot and everybody hates you, shut up'
const SESSION = JSON.stringify({ token: 'session-token', expiresAt: new Date(Date.now() + 1e8).toISOString(), user: { id: 1, webId: 'https://pod.example/a', name: 'a' } })
let ok = true
const check = (name, good, shown) => { ok &&= good; console.log(good ? 'PASS' : 'FAIL', name, JSON.stringify(shown)) }
for (const name of process.argv.slice(2)) {
  const browser = await playwright[name].launch()
  const page = await browser.newPage()
  const told = []
  page.on('console', m => told.push(m.text()))
  page.on('pageerror', e => told.push(String(e)))
  await page.addInitScript(([k, v]) => localStorage.setItem(k, v), [process.env.SESSION_KEY, SESSION])
  await page.goto('http://localhost:4173/')
  const ask = (key, text) => page.evaluate(([k, t]) => window.harm(k, t), [key, text])
  const kind = await ask(KEY, 'We planted tomatoes and basil on the balcony this weekend')
  check(`${name}: an everyday post`, kind.kinds?.length === 0, kind)
  const rude = await ask(KEY, RUDE)
  check(`${name}: a rude post`, rude.kinds?.length > 0, rude)
  const wrong = await ask('sk-not-a-key', 'hello')
  check(`${name}: a wrong key`, wrong.error === 'KEY_REFUSED', wrong)
  await page.waitForTimeout(32_000)
  const later = await ask(KEY, 'Good morning everyone')
  check(`${name}: after the tunnel closed for silence`, later.kinds?.length === 0, later)
  const holds = await (await fetch('http://localhost:8794/holds', { method: 'POST', body: JSON.stringify([KEY, RUDE, 'pathetic', 'Bearer', 'moderations']) })).json()
  check(`${name}: the relay saw no key and no words`, holds.bytes > 1000 && holds.found.every(f => !f), holds)
  await fetch('http://localhost:8794/middle')
  rmSync('mitm-read', { force: true })
  await page.reload()
  const middle = await ask(KEY, 'hello')
  check(`${name}: someone in the middle with another certificate gets nothing`, middle.error === 'UNREACHABLE' && !existsSync('mitm-read'), { ...middle, read: existsSync('mitm-read') })
  await fetch('http://localhost:8794/middle')
  await page.evaluate(k => localStorage.removeItem(k), process.env.SESSION_KEY)
  // The tunnel's file doesn't arrive: an answer all the same, and the next try works.
  const cut = await browser.newPage()
  await cut.addInitScript(([k, v]) => localStorage.setItem(k, v), [process.env.SESSION_KEY, SESSION])
  await cut.route('**/*.wasm', route => route.abort())
  await cut.goto('http://localhost:4173/')
  const none = await cut.evaluate(([k, t]) => window.harm(k, t), [KEY, 'hello'])
  await cut.unroute('**/*.wasm')
  const again = await cut.evaluate(([k, t]) => window.harm(k, t), [KEY, RUDE])
  check(`${name}: the tunnel's file fails, and comes the next time`, none.error === 'UNREACHABLE' && none.ms < 15_000 && again.kinds?.length > 0, { none, again })
  // Interrupted at any moment: nothing goes on running.
  const busy = await cut.evaluate(async k => {
    const real = window.setInterval; let clocks = 0; const live = new Set()
    window.setInterval = (work, ms) => { const id = real(() => { clocks++; work() }, ms); live.add(id); return id }
    const said = await Promise.all([1, 5, 20, 60, 150, 300].map(ms => window.harm(k, 'hello there', ms)))
    await new Promise(done => setTimeout(done, 500)); clocks = 0
    await new Promise(done => setTimeout(done, 1000))
    const still = clocks; window.setInterval = real
    return { said: said.map(s => s.error ?? 'answered'), still }
  }, KEY)
  const after = await cut.evaluate(([k, t]) => window.harm(k, t), [KEY, RUDE])
  check(`${name}: interrupted, it stops and goes on working`, busy.still === 0 && after.kinds?.length > 0, { ...busy, after })
  await browser.close()
  const said = told.join('\n')
  check(`${name}: nothing about it in the console`, !said.includes(KEY) && !said.includes('pathetic') && !/Content Security Policy/i.test(said), told.slice(0, 5).map(t => t.slice(0, 160).replaceAll(KEY, '[key]')))
}
process.exit(ok ? 0 : 1)
