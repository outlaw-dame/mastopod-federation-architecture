// Temporary: finds which part of our actor document Mitra's code refuses.
import { readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";

const base = "http://127.0.0.1:8383";
const { AP_INTEROP_ACTOR_URI: actor, AP_INTEROP_USERNAME: username, AP_INTEROP_PASSWORD_FILE: passwordFile } = process.env;
const log = passwordFile.replace(/password$/, "server.log");
const json = async (path, init) => (await fetch(base + path, init)).json();
const post = (path, body) =>
  json(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const redirect = "urn:ietf:wg:oauth:2.0:oob";
const app = await post("/api/v1/apps", { client_name: "probe", redirect_uris: redirect, scopes: "read write" });
const { access_token: token } = await post("/oauth/token", {
  grant_type: "password", client_id: app.client_id, client_secret: app.client_secret, redirect_uri: redirect,
  scope: "read write", username, password: readFileSync(passwordFile, "utf8"),
});
const real = await (await fetch(actor, { headers: { accept: 'application/ld+json; profile="https://www.w3.org/ns/activitystreams"' } })).json();
console.log("ACTOR", JSON.stringify(real));

const variants = {};
const without = (value, ...keys) => Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)));
variants.real = real;
for (const key of Object.keys(real)) if (!["id"].includes(key)) variants[`minus ${key}`] = without(real, key);
const key = [real.publicKey].flat()[0] ?? {};
const least = {
  "@context": real["@context"], id: real.id, type: "Person", preferredUsername: real.preferredUsername,
  inbox: real.inbox, outbox: real.outbox,
  publicKey: { id: key.id, owner: real.id, publicKeyPem: key.publicKeyPem },
};
variants.least = least;
for (const name of Object.keys(real)) if (JSON.stringify(real[name]) !== JSON.stringify(least[name])) variants[`least plus ${name}`] = { ...least, [name]: real[name] };

const port = 8998;
const names = Object.keys(variants);
const server = createServer((request, response) => {
  const index = Number(/^\/v(\d+)/.exec(request.url)?.[1] ?? -1);
  if (!names[index]) return response.writeHead(404).end();
  const text = JSON.stringify(variants[names[index]]).replaceAll(actor, `http://127.0.0.1:${port}/v${index}`);
  response.writeHead(200, { "content-type": "application/activity+json" }).end(text);
}).listen(port, "127.0.0.1");
for (const [index, name] of names.entries()) {
  const from = statSync(log).size;
  const url = encodeURIComponent(`http://127.0.0.1:${port}/v${index}`);
  const found = await json(`/api/v2/search?q=${url}&resolve=true&limit=5`, { headers: { authorization: `Bearer ${token}` } }).catch(String);
  await new Promise((resolve) => setTimeout(resolve, 60));
  const lines = readFileSync(log).subarray(from).toString().split("\n").filter((line) => /WARN|ERROR|invalid/.test(line));
  console.log(`PROBE ${name}: accounts=${found?.accounts?.length ?? JSON.stringify(found)} ${lines.map((line) => line.slice(20, 330)).join(" | ")}`);
}
server.close();
