import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { clearPendingSignIns, hostedAccountRoutes, hostedCallback, setBrowserOpener } from "../src/hostedAccount.js";
import { startNotchedServer } from "../src/server.js";
import { call, makeHelpers, scratchProject, scratchWorld, type Scratch } from "./harness.js";

const ISSUED = "ntch_issued_by_fake_server_0001";
let world: Scratch;
let project: string;
let hosted: { url: string; challenges: string[]; revoked: boolean; seen: string[]; close(): Promise<void> };
const opened: string[] = [];

/** A fake Notched Hosted: checks PKCE like the real one, issues one token, knows one account. */
async function fakeHosted() {
  const state = { challenges: [] as string[], revoked: false, seen: [] as string[] };
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      state.seen.push(`${req.method} ${req.url}`);
      const json = (status: number, body?: unknown) => { res.writeHead(status, body ? { "Content-Type": "application/json" } : {}); res.end(body ? JSON.stringify(body) : undefined); };
      const bearer = req.headers.authorization === `Bearer ${ISSUED}` && !state.revoked;
      if (req.method === "POST" && req.url === "/v1/connect/token") {
        const body = JSON.parse(raw);
        const challenge = createHash("sha256").update(body.code_verifier).digest("base64url");
        if (body.code !== "good-code" || !state.challenges.includes(challenge) || !/^http:\/\/127\.0\.0\.1:\d+\/hosted\/callback$/.test(body.redirect_uri)) return json(400, { error: { code: "invalid-grant", message: "No." } });
        return json(200, { token: ISSUED, label: "Notched Desktop on test" });
      }
      if (req.method === "GET" && req.url === "/v1/account") return bearer ? json(200, { account: { name: "Acme" }, plan: "design-partner", periodUsed: 0.25, periodEndsAt: "2026-12-14T00:00:00Z", token: { label: "Notched Desktop on test" } }) : json(401, { error: { code: "token-invalid", message: "Not accepted." } });
      if (req.method === "DELETE" && req.url === "/v1/token") { if (!bearer) return json(401, { error: { code: "token-invalid", message: "Not accepted." } }); state.revoked = true; return json(204); }
      json(404, { error: { code: "not-found", message: "No." } });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return Object.assign(state, { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) });
}

before(async () => {
  world = scratchWorld();
  project = scratchProject(world, "app");
  hosted = await fakeHosted();
  writeFileSync(join(world.home, ".env.local"), `NOTCHED_HOSTED_URL=${hosted.url}\n`);
  setBrowserOpener(async (url) => { opened.push(url); return true; });
});
after(async () => {
  setBrowserOpener(null);
  clearPendingSignIns();
  await hosted.close();
  world.restore();
});

const envFile = () => readFileSync(join(world.home, ".env.local"), "utf8");

test("sign in through the browser: PKCE code back to this Desktop becomes a saved token; sign out revokes and removes it", async () => {
  const helpers = makeHelpers(project, world.repo);
  assert.equal(((await call(hostedAccountRoutes, helpers, "GET", "/api/hosted/account")).body as { state: string }).state, "not-connected");

  const started = await call(hostedAccountRoutes, helpers, "POST", "/api/hosted/signin", {});
  assert.equal(started.status, 200, started.raw);
  const url = new URL((started.body as { url: string }).url);
  assert.equal(opened.at(-1), url.toString(), "opened in the system browser");
  assert.equal(url.origin + url.pathname, new URL("/connect", hosted.url).toString());
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.match(url.searchParams.get("redirect_uri")!, /^http:\/\/127\.0\.0\.1:\d+\/hosted\/callback$/);
  hosted.challenges.push(url.searchParams.get("code_challenge")!);
  const state = url.searchParams.get("state")!;

  assert.equal((await hostedCallback(new URL(`http://127.0.0.1:1/hosted/callback?code=good-code&state=not-${state}`))).outcome, "expired", "an unknown state does nothing");
  assert.doesNotMatch(envFile(), /NOTCHED_HOSTED_TOKEN/);
  assert.equal((await hostedCallback(new URL(`http://127.0.0.1:1/hosted/callback?code=good-code&state=${state}`))).outcome, "connected");
  assert.ok(envFile().includes(`NOTCHED_HOSTED_TOKEN=${ISSUED}`), "saved in this machine's Notched folder");
  assert.equal((await hostedCallback(new URL(`http://127.0.0.1:1/hosted/callback?code=good-code&state=${state}`))).outcome, "expired", "a state works once");

  const account = (await call(hostedAccountRoutes, helpers, "GET", "/api/hosted/account"));
  assert.deepEqual({ ...(account.body as object), address: undefined }, { state: "ok", account: { name: "Acme" }, plan: "design-partner", periodUsed: 0.25, periodEndsAt: "2026-12-14T00:00:00Z", token: { label: "Notched Desktop on test" }, tokenSource: "machine", address: undefined, manageUrl: new URL("/account", hosted.url).toString() });
  assert.ok(!account.raw.includes(ISSUED), "the token never reaches the screen");

  const preview = await call(hostedAccountRoutes, helpers, "POST", "/api/hosted/signout/preview", {});
  assert.equal(preview.status, 200, preview.raw);
  assert.ok(envFile().includes("NOTCHED_HOSTED_TOKEN"), "a preview changes nothing");
  const done = await call(hostedAccountRoutes, helpers, "POST", "/api/hosted/signout/apply", { token: (preview.body as { token: string }).token, confirm: true });
  assert.equal(done.status, 200, done.raw);
  assert.equal(hosted.revoked, true, "revoked on the server");
  assert.doesNotMatch(envFile(), /NOTCHED_HOSTED_TOKEN/);
  assert.equal(((done.body as { account: { state: string } }).account).state, "not-connected");
});

test("a cancelled sign-in or a code the server refuses saves nothing", async () => {
  const helpers = makeHelpers(project, world.repo);
  const stateOf = async () => new URL(((await call(hostedAccountRoutes, helpers, "POST", "/api/hosted/signin", {})).body as { url: string }).url).searchParams.get("state")!;
  assert.equal((await hostedCallback(new URL(`http://127.0.0.1:1/hosted/callback?error=access_denied&state=${await stateOf()}`))).outcome, "cancelled");
  assert.equal((await hostedCallback(new URL(`http://127.0.0.1:1/hosted/callback?code=bad-code&state=${await stateOf()}`))).outcome, "failed");
  assert.equal(existsSync(join(world.home, ".env.local")) ? /NOTCHED_HOSTED_TOKEN/.test(envFile()) : false, false);
  const signout = await call(hostedAccountRoutes, helpers, "POST", "/api/hosted/signout/preview", {});
  assert.equal(signout.status, 409, "nothing to sign out");
});

function get(port: number, path: string, headers: Record<string, string>): Promise<{ status: number; body: string; location?: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method: "GET", headers }, (res) => { let body = ""; res.on("data", (chunk) => { body += chunk; }); res.on("end", () => resolve({ status: res.statusCode ?? 0, body, ...(res.headers.location ? { location: res.headers.location } : {}) })); });
    req.on("error", reject);
    req.end();
  });
}

test("only the sign-in callback accepts a navigation from another site, and it answers with a page of its own", async () => {
  const server = await startNotchedServer({ port: 0 });
  try {
    const crossSite = { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" };
    const back = await get(server.port, "/hosted/callback?code=x&state=unknown", crossSite);
    // Not a redirect into the app: a navigation that began on another site stays cross-site through redirects.
    assert.equal(back.status, 200);
    assert.equal(back.location, undefined);
    assert.match(back.body, /This sign-in has expired/);
    assert.doesNotMatch(back.body, /unknown/, "nothing from the address is echoed");
    assert.equal((await get(server.port, "/hosted/callback?code=x&state=unknown", { "sec-fetch-site": "cross-site", "sec-fetch-mode": "cors" })).status, 403, "not a fetch from another site");
    assert.equal((await get(server.port, "/api/settings", crossSite)).status, 403, "every other route still refuses other sites");
    assert.equal((await get(server.port, "/", crossSite)).status, 403);
  } finally { await server.close(); }
});
