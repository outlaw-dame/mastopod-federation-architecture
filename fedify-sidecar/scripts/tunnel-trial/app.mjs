// Paper itself: add the key in Settings, then write posts, with OpenAI answering for real.
import { createServer } from 'node:http'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import * as playwright from 'playwright'
const types = { '.html': 'text/html', '.js': 'text/javascript', '.wasm': 'application/wasm', '.css': 'text/css', '.svg': 'image/svg+xml' }
const csp = /Content-Security-Policy "([^"]+)"/.exec(readFileSync('memoryweb/Caddyfile', 'utf8'))[1].replace("connect-src 'self'", "connect-src 'self' http://localhost:8794 ws://localhost:8794").replace('; upgrade-insecure-requests', '')
createServer((q, r) => {
  let file = join('app', new URL(q.url, 'http://x').pathname)
  if (!existsSync(file) || !extname(file)) file = 'app/index.html'
  r.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream', 'content-security-policy': csp }).end(readFileSync(file))
}).listen(4174)
mkdirSync('shots', { recursive: true })
const name = process.argv[2], KEY = process.env.OPENAI_API_KEY
const browser = await playwright[name].launch()
const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, ignoreHTTPSErrors: true, serviceWorkers: 'block' })
await context.addInitScript(([k, v]) => { if (!sessionStorage.getItem('been')) { sessionStorage.setItem('been', '1'); localStorage.setItem(k, v); localStorage.setItem('paper-onboarding-complete', 'yes') } }, [process.env.SESSION_KEY, JSON.stringify({ token: 'session-token', expiresAt: new Date(Date.now() + 1e8).toISOString(), user: { id: 1, webId: 'https://pod.example/a', name: 'Ada', email: 'a@example.com' } })])
const page = await context.newPage()
page.setDefaultTimeout(15_000)
const told = []
page.on('console', m => told.push(m.text())); page.on('pageerror', e => told.push(String(e)))
let ok = true
const check = (what, good, shown = '') => { ok &&= !!good; console.log(good ? 'PASS' : 'FAIL', `${name}: ${what}`, JSON.stringify(shown).slice(0, 300)) }
const posted = async () => (await fetch('http://localhost:8794/posted')).json()
const shot = label => page.screenshot({ path: `shots/${name}-${label}.png` })
// Paper keeps its pages out of the address.
const view = () => document.querySelector('.view.tab-active, .view-main').f7View
const open = async path => {
  await page.goto('http://localhost:4174/')
  await page.waitForFunction(() => document.querySelector('.view.tab-active, .view-main')?.f7View?.router?.currentRoute)
  await page.evaluate(`(${view})().router.navigate(${JSON.stringify(path)})`)
}
const leaves = () => page.locator('[contenteditable="true"]').first().waitFor({ state: 'detached' })
try {
  await open('/settings/')
  await page.getByRole('button', { name: /^Intelligence/ }).click()
  await page.getByLabel('Key for OpenAI').fill('sk-wrong')
  await shot('1-page')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await page.getByRole('alert').filter({ hasText: 'didn’t accept' }).waitFor()
  check('a wrong key is told', true)
  await page.getByLabel('Key for OpenAI').fill(KEY)
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await page.getByText('Only on this device.').waitFor()
  await shot('2-saved')
  const stored = await page.evaluate(async k => {
    const db = await new Promise(done => { const r = indexedDB.open('paper-ai'); r.onsuccess = () => done(r.result) })
    const rows = await new Promise(done => { const r = db.transaction('own').objectStore('own').getAll(); r.onsuccess = () => done(r.result) })
    const raw = await crypto.subtle.exportKey('raw', rows[0].key).then(() => 'exported', e => e.name)
    return { rows: rows.length, plain: rows[0].sealed.includes(k) || JSON.stringify(localStorage).includes(k), raw }
  }, KEY)
  check('the key is sealed, and its lock can’t be taken out', stored.rows === 1 && !stored.plain && stored.raw !== 'exported', stored)

  const write = async text => {
    await open('/compose/')
    const box = page.locator('[contenteditable="true"]').first()
    await box.click(); await box.pressSequentially(text)
  }
  const post = () => page.getByRole('button', { name: 'Post', exact: true }).first().click()
  await write('We planted tomatoes and basil today')
  await post()
  await leaves()
  check('an everyday post goes straight out', (await posted()).length === 1, (await posted()).length)

  await write('You are a pathetic worthless idiot and everybody hates you')
  await post()
  const dialog = page.getByRole('dialog', { name: 'Post it as it is?' })
  await dialog.waitFor()
  await shot('3-second-look')
  check('a rude one is held out to its author', (await posted()).length === 1, await dialog.innerText())
  await page.keyboard.press('Tab'); await page.keyboard.press('Tab'); await page.keyboard.press('Tab')
  check('Tab stays in the dialog', await dialog.evaluate(d => d.contains(document.activeElement)))
  await page.getByRole('button', { name: 'Change it' }).click()
  await dialog.waitFor({ state: 'detached' })
  await post(); await dialog.waitFor()
  await page.getByRole('button', { name: 'Post anyway' }).click()
  await leaves()
  check('and goes out once when they want it to', (await posted()).length === 2, (await posted()).length)

  await write('You are a pathetic worthless idiot')
  await post()
  await page.locator('[contenteditable="true"]').first().pressSequentially(' not')
  await page.waitForTimeout(3000)
  check('one changed meanwhile waits for another tap', (await posted()).length === 2 && await dialog.count() === 0, (await posted()).length)
  await page.getByRole('button', { name: /^Audience/ }).click()
  await post()
  await leaves()
  check('a followers post isn’t read by the AI', (await posted()).length === 3 && (await posted())[2].audience === 'followers', (await posted())[2])

  await open('/settings/')
  await page.getByRole('button', { name: /^Intelligence/ }).click()
  await page.getByRole('button', { name: 'Remove OpenAI' }).click()
  await page.getByLabel('Key for OpenAI').waitFor()
  check('it can be removed', true)
  // The translation key: the real DeepL and Proton answer through the tunnel, a server of one's own directly.
  await open('/settings/')
  await page.getByRole('button', { name: /^Translation/ }).click()
  const service = page.locator('form select')
  for (const [id, title, key] of [['deepl', 'DeepL', 'paper-trial-wrong'], ['deepl', 'DeepL', 'paper-trial-wrong:fx'], ['proton', 'Proton Translate', 'paper-trial-wrong']]) {
    await service.selectOption(id)
    await page.getByLabel(`Key for ${title}`).fill(key)
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    const alert = page.getByRole('alert')
    await alert.waitFor()
    check(`${title} itself refuses a wrong key${key.endsWith(':fx') ? ' of the free plan' : ''}`, /didn’t accept your key/.test(await alert.innerText()), await alert.innerText())
  }
  await service.selectOption('libretranslate')
  await page.getByLabel('Address of the LibreTranslate server').fill('localhost:8795')
  await page.getByLabel('Key for LibreTranslate').fill('wrong')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await page.getByRole('alert').filter({ hasText: 'didn’t accept' }).waitFor()
  await page.getByLabel('Key for LibreTranslate').fill('libre-secret')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await page.getByText('Only on this device.').waitFor()
  await shot('5-translation')
  const lock = await page.evaluate(async () => {
    const db = await new Promise(done => { const r = indexedDB.open('paper-translation'); r.onsuccess = () => done(r.result) })
    const rows = await new Promise(done => { const r = db.transaction('own').objectStore('own').getAll(); r.onsuccess = () => done(r.result) })
    return { rows: rows.length, plain: rows[0].sealed.includes('libre-secret') || JSON.stringify(localStorage).includes('libre-secret') }
  })
  check('a server of one’s own is tried and its key sealed here', lock.rows === 1 && !lock.plain, lock)
  const heard = await (await fetch('http://localhost:8794/heard')).json()
  check('Memory was told no key', !/paper-trial-wrong|libre-secret/.test(heard.join()) && heard.length > 0, heard.length)
  await page.getByRole('button', { name: 'Remove your LibreTranslate key' }).click()
  await page.getByLabel('Key for DeepL').or(page.getByLabel('Key for LibreTranslate')).waitFor()
  check('the translation key can be removed', true)
  await page.emulateMedia({ colorScheme: 'dark' }); await shot('4-dark')
} catch (error) {
  await shot('failed'); console.log('PAGE', page.url(), (await page.locator('body').innerText()).slice(0, 700).replaceAll('\n', ' / ')); check('ran to the end', false, String(error).replaceAll(KEY, '[key]').slice(0, 280))
}
const said = told.join('\n')
check('no key in the console, and nothing refused by the page’s rules', !said.includes(KEY) && !/Content Security Policy/i.test(said), told.filter(t => /Policy/.test(t)).slice(0, 2))
await browser.close(); process.exit(ok ? 0 : 1)
// Run again after the review: 2026-12-28T20:00:09Z
