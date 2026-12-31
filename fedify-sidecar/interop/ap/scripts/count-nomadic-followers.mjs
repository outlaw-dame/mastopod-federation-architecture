// How many times the Pod's actor is among the nomadic account's followers, as its own program (Minimitra) lists them.
import { readFileSync } from "node:fs";

const base = "http://127.0.0.1:8383";
const { AP_INTEROP_ACTOR_URI: actor, AP_INTEROP_USERNAME: username, AP_INTEROP_PASSWORD_FILE: passwordFile } = process.env;

async function json(path, init) {
  const response = await fetch(base + path, init);
  if (!response.ok) throw new Error(`${path}: ${response.status} ${(await response.text()).slice(0, 300)}`);
  return response.json();
}
const post = (path, body) =>
  json(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

const redirect = "urn:ietf:wg:oauth:2.0:oob";
const app = await post("/api/v1/apps", { client_name: "interop", redirect_uris: redirect, scopes: "read write" });
const { access_token: token } = await post("/oauth/token", {
  grant_type: "password",
  client_id: app.client_id,
  client_secret: app.client_secret,
  redirect_uri: redirect,
  scope: "read write",
  username,
  password: readFileSync(passwordFile, "utf8"),
});
const headers = { authorization: `Bearer ${token}` };
const me = await json("/api/v1/accounts/verify_credentials", { headers });
const followers = await json(`/api/v1/accounts/${me.id}/followers?limit=80`, { headers });
console.log(followers.filter((account) => [account.url, account.uri, account.actor_id].includes(actor)).length);
