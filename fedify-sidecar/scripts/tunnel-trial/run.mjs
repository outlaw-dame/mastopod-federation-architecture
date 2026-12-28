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
let ok = true
const check = (name, good, shown) => { ok &&= good; console.log(good ? 'PASS' : 'FAIL', name, JSON.stringify(shown)) }
for (const name of process.argv.slice(2)) {
  const browser = await playwright[name].launch()
  const page = await browser.newPage()
  const told = []
  page.on('console', m => told.push(m.text()))
  page.on('pageerror', e => told.push(String(e)))
  await page.addInitScript(([k, v]) => localStorage.setItem(k, v), [process.env.SESSION_KEY, JSON.stringify({ token: 'session-token', expiresAt: Date.now() + 1e8, user: { id: 1, webId: 'https://pod.example/a', name: 'a' } })])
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
  await browser.close()
  const said = told.join('\n')
  check(`${name}: nothing about it in the console`, !said.includes(KEY) && !said.includes('pathetic') && !/Content Security Policy/i.test(said), told.slice(0, 5).map(t => t.slice(0, 160).replaceAll(KEY, '[key]')))
}
process.exit(ok ? 0 : 1)
