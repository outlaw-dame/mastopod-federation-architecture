/** Serves the page with the rules Paper's own server sends (Caddyfile), opens it in one browser after another and logs times, memory and errors: node run.mjs chromium|webkit|ios ... */
import { execFileSync, execSync } from "node:child_process";
import { createReadStream, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
const need = createRequire(join(process.cwd(), "x.js")), wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const RULES = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; script-src-attr 'none'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' https: data: blob:; connect-src 'self' https:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";
const TYPE = { js: "text/javascript", mjs: "text/javascript", wasm: "application/wasm", json: "application/json", html: "text/html" };
const minutes = Number(process.env.MINUTES || 5), told = new Map();
createServer((request, response) => {
  const url = new URL(request.url, "http://localhost"), name = url.searchParams.get("name");
  if (request.method === "POST") {
    let body = ""; request.on("data", (chunk) => { body += chunk; }).on("end", () => {
      if (url.pathname === "/say") console.log(`  [${name}] ${JSON.parse(body)}`); else told.get(name)?.(JSON.parse(body));
      response.end();
    }); return;
  }
  const path = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname.slice(1)), file = join(process.cwd(), "site", path);
  if (path.includes("..") || !existsSync(file) || !statSync(file).isFile()) { response.writeHead(404).end(); return; }
  const size = statSync(file).size, range = /bytes=(\d+)-(\d*)/u.exec(request.headers.range ?? ""), head = { "content-type": TYPE[path.split(".").at(-1)] ?? "application/octet-stream", "content-security-policy": RULES, "accept-ranges": "bytes", "cache-control": "no-store" };
  const from = range ? Number(range[1]) : 0, to = range?.[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
  response.writeHead(range ? 206 : 200, { ...head, "content-length": to - from + 1, ...(range ? { "content-range": `bytes ${from}-${to}/${size}` } : {}) });
  createReadStream(file, { start: from, end: to }).pipe(response);
}).listen(8123);
/** Resident memory now, in MB: the largest page process and the largest graphics process. */
const memory = () => {
  const rows = execSync("ps -axo rss=,args= -ww", { maxBuffer: 1e8 }).toString().split("\n"), top = (test) => Math.max(0, ...rows.filter((row) => test.test(row)).map((row) => Number.parseInt(row, 10) / 1024));
  return [top(/--type=renderer|WebKit\.WebContent|WebKitWebProcess/u), top(/--type=gpu-process|WebKit\.GPU|WebKitGPUProcess/u)];
};
async function one(name, address, open) {
  const peak = [0, 0], timer = setInterval(() => { try { memory().forEach((mb, i) => { peak[i] = Math.max(peak[i], mb); }); } catch { /* Next time. */ } }, 1000);
  const before = memory(), said = new Promise((resolve) => told.set(name, resolve));
  let close; try { close = await open(address); } catch (error) { console.log(`[${name}] didn't open: ${String(error).slice(0, 200)}`); clearInterval(timer); return; }
  const result = await Promise.race([said, wait((minutes + 6) * 60_000).then(() => ({ failed: "no answer in time (the page may have been ended)" }))]);
  const after = memory(); clearInterval(timer); await close?.();
  if (result.failed) { console.log(`[${name}] FAILED ${result.failed}`); return; }
  const times = [...result.times].sort((a, b) => a - b), at = (part) => Math.round(times[Math.floor(times.length * part)]);
  console.log(`[${name}] ready in ${(result.load / 1000).toFixed(1)} s; ${times.length} texts, ms each: middle ${at(.5)}, slowest tenth ${at(.9)}; page memory MB before ${Math.round(before[0])}, most ${Math.round(peak[0])}, after ${Math.round(after[0])}; graphics process most ${Math.round(peak[1])}`);
  writeFileSync(`r-${name}.json`, JSON.stringify(result.scores));
}
for (const browser of process.argv.slice(2)) {
  for (const [engine, device] of [["litert", "wasm"], ["litert", "webgpu"], ["transformers", "wasm"], ["transformers", "webgpu"]]) {
    if (process.env.ONLY && !process.env.ONLY.includes(device)) continue;
    const name = `${browser}-${engine}-${device}`, address = `http://localhost:8123/?engine=${engine}&device=${device}&name=${name}&minutes=${minutes}`;
    if (browser === "ios") {
      await one(name, address, async (url) => { execFileSync("xcrun", ["simctl", "openurl", "booted", url]); return async () => { try { execFileSync("xcrun", ["simctl", "terminate", "booted", "com.apple.mobilesafari"]); } catch { /* Gone already. */ } await wait(3000); }; });
    } else {
      const { [browser]: kind } = need("playwright");
      await one(name, address, async (url) => { const b = await kind.launch(browser === "chromium" ? { args: ["--enable-unsafe-webgpu"] } : {}); const page = await b.newPage(); page.on("crash", () => told.get(name)?.({ failed: "the page crashed" })); page.on("console", (m) => { if (m.type() === "error") console.log(`  [${name}] console: ${m.text().slice(0, 200)}`); }); await page.goto(url); return () => b.close(); });
    }
  }
}
process.exit(0);
