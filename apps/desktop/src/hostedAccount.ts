import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { join } from "node:path";
import { readPluginState, sourceWithPlugin } from "@notched/adapter-claude-code";
import { notchedHome } from "@notched/home";
import { createProvider, describeProviderSettings, exchangeHostedConnectCode, HOSTED_DEFAULT_URL, HostedError, hostedBaseUrl, hostedConnectUrl, loadProviderEnvironment, type HostedProvider } from "@notched/models";
import { writeEnvSetting } from "./modelSettings.js";
import type { ScreenRoutes } from "./routes.js";

/**
 * Desktop's side of a Notched account: sign in through the browser on
 * notched.dev, which hands a one-time code back to this Desktop on this computer (PKCE, S256), and the code becomes a
 * token saved in ~/.notched/.env.local. The token is never sent to the screen or logged.
 */

const SIGN_IN_TTL_MS = 10 * 60_000;
const MAX_PENDING = 20;
export const CALLBACK_PATH = "/hosted/callback";

interface PendingSignIn { verifier: string; redirectUri: string; baseUrl: string; expiresAt: number }
const pending = new Map<string, PendingSignIn>();

/** Where the token in use comes from; Desktop can only sign out a token it keeps itself (machine). */
type TokenSource = "machine" | "project" | "environment" | "plugin" | "missing";

export type HostedAccountView =
  | { state: "not-connected"; address: string; manageUrl: string; lastSignIn?: { outcome: SignInOutcome; code?: string; at: number } | null }
  | { state: "ok"; account: { name: string }; plan: string; periodUsed: number; periodEndsAt: string; token: { label: string }; tokenSource: TokenSource; address: string; manageUrl: string }
  | { state: "refused"; code: string; message: string; tokenSource: TokenSource; address: string; manageUrl: string }
  | { state: "unreachable"; message: string; tokenSource: TokenSource; address: string; manageUrl: string };

export const hostedAccountRoutes: ScreenRoutes = async (url, method, request, response, helpers) => {
  if (url.pathname === "/api/hosted/account" && method === "GET") {
    helpers.sendJson(response, 200, await readHostedAccount(helpers.projectRoot));
    return true;
  }
  // Starts a sign-in: the screen opens the returned address in the browser; the answer comes back to /hosted/callback.
  if (url.pathname === "/api/hosted/signin" && method === "POST") {
    const env = await loadProviderEnvironment(helpers.projectRoot);
    let baseUrl: string;
    try { baseUrl = hostedBaseUrl(env); } catch (error) { helpers.fail(400, error instanceof Error ? error.message : String(error)); }
    const port = Number(url.port);
    if (!Number.isInteger(port) || port <= 0) helpers.fail(503, "The local server is still starting.");
    const now = Date.now();
    for (const [key, item] of pending) if (item.expiresAt < now) pending.delete(key);
    while (pending.size >= MAX_PENDING) pending.delete(pending.keys().next().value as string);
    const state = randomBytes(24).toString("base64url");
    const verifier = randomBytes(32).toString("base64url");
    const redirectUri = `http://127.0.0.1:${port}${CALLBACK_PATH}`;
    pending.set(state, { verifier, redirectUri, baseUrl: baseUrl!, expiresAt: now + SIGN_IN_TTL_MS });
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const signInUrl = hostedConnectUrl(baseUrl!, { redirectUri, state, codeChallenge: challenge, device: hostname() || "this computer" });
    // In the system browser, where the person is signed in to GitHub (the Desktop window opens no other sites).
    const opened = await openInBrowser(signInUrl);
    helpers.sendJson(response, 200, { url: signInUrl, opened });
    return true;
  }
  if (url.pathname === "/api/hosted/signout/preview" && method === "POST") {
    const source = await tokenSource(helpers.projectRoot);
    if (source === "missing") helpers.fail(409, "No Notched account is connected on this computer.");
    if (source !== "machine") helpers.fail(409, elsewhere(source));
    const path = join(notchedHome(), ".env.local");
    const token = helpers.previews.remember("hosted-signout", { path });
    helpers.sendJson(response, 200, { token, changes: [
      "Revoke this computer's Notched token on Notched Hosted, so it can no longer be used anywhere.",
      `Remove NOTCHED_HOSTED_TOKEN from ${path}.`,
      "Council and Supervisor on Notched Hosted stop working here until you sign in again; your own keys are not touched.",
    ] });
    return true;
  }
  if (url.pathname === "/api/hosted/signout/apply" && method === "POST") {
    const body = await helpers.readJsonBody(request) as Record<string, unknown>;
    if (body?.["confirm"] !== true || typeof body["token"] !== "string") helpers.fail(400, "Signing out needs an explicit confirm after the preview.");
    const plan = helpers.previews.take("hosted-signout", body["token"] as string) as { path: string } | undefined;
    if (!plan) helpers.fail(400, "Unknown, expired, or already used preview. Preview again.");
    const done: string[] = [];
    try {
      await (createProvider("hosted", { projectRoot: helpers.projectRoot }) as HostedProvider).revokeToken();
      done.push("Revoked the token on Notched Hosted.");
    } catch {
      done.push("Notched Hosted could not be reached, so the token was not revoked there; revoke it on notched.dev (Account, Tokens).");
    }
    await writeEnvSetting(plan!.path, "NOTCHED_HOSTED_TOKEN", null);
    done.push("Removed the token from this computer.");
    helpers.sendJson(response, 200, { done, account: await readHostedAccount(helpers.projectRoot) });
    return true;
  }
  return false;
};

export type SignInOutcome = "connected" | "cancelled" | "expired" | "failed";
/** The last sign-in's outcome, so the Account screen (which waits in the Desktop window) can show it. */
let lastSignIn: { outcome: SignInOutcome; code?: string; at: number } | null = null;

/**
 * The browser comes back here from notched.dev with `code` and `state` (or `error`). The only Desktop route a
 * cross-site navigation may reach; nothing happens without a state this Desktop issued in the last ten minutes.
 * The browser gets a page of its own, not the app: a navigation that started on another site stays cross-site through
 * its redirects, and the app's screens refuse those.
 */
export async function hostedCallback(url: URL): Promise<{ outcome: SignInOutcome; code?: string }> {
  const result = await finishSignIn(url);
  // An unknown state is not this Desktop's sign-in: it must not overwrite the outcome of one in progress.
  if (result.outcome !== "expired") lastSignIn = { ...result, at: Date.now() };
  return result;
}

async function finishSignIn(url: URL): Promise<{ outcome: SignInOutcome; code?: string }> {
  const state = url.searchParams.get("state") ?? "";
  const item = pending.get(state);
  if (!item || item.expiresAt < Date.now()) return { outcome: "expired" };
  pending.delete(state);
  if (url.searchParams.get("error")) return { outcome: "cancelled" };
  const code = url.searchParams.get("code");
  if (!code) return { outcome: "failed" };
  try {
    const { token } = await exchangeHostedConnectCode(item.baseUrl, { code, codeVerifier: item.verifier, redirectUri: item.redirectUri });
    await writeEnvSetting(join(notchedHome(), ".env.local"), "NOTCHED_HOSTED_TOKEN", token);
    return { outcome: "connected" };
  } catch (error) {
    return { outcome: "failed", ...(error instanceof HostedError ? { code: error.code } : {}) };
  }
}

const CALLBACK_TEXT: Record<SignInOutcome, [string, string]> = {
  connected: ["Signed in", "This computer is connected to your Notched account. Notched is open again; you can close this tab."],
  cancelled: ["Sign-in cancelled", "Nothing changed. You can close this tab."],
  expired: ["This sign-in has expired", "It took too long or was already used. Start again in Notched, Account."],
  failed: ["Sign-in did not finish", "Notched Hosted did not accept the code. Start again in Notched, Account."],
};

/** The page the browser shows after coming back. Fixed text only: nothing from the address is echoed. */
export function callbackPage(outcome: SignInOutcome): string {
  const [title, text] = CALLBACK_TEXT[outcome];
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title} · Notched</title><link rel="stylesheet" href="/styles.css"></head><body><main class="callback-page"><h1>${title}</h1><p>${text}</p></main></body></html>`;
}

export async function readHostedAccount(projectRoot: string): Promise<HostedAccountView> {
  const env = await loadProviderEnvironment(projectRoot);
  let address: string;
  try { address = hostedBaseUrl(env); } catch { address = env.NOTCHED_HOSTED_URL ?? ""; }
  const manageUrl = manageAddress(address);
  const source = await tokenSource(projectRoot);
  if (source === "missing") return { state: "not-connected", address, manageUrl, lastSignIn };
  // A token the plugin holds is not readable here (Claude Code keeps it); Desktop can only say it is there.
  if (source === "plugin") return { state: "unreachable", message: "The Notched plugin in Claude Code holds this computer's token, so Desktop cannot use it to show the account. Claude Code sessions use it.", tokenSource: source, address, manageUrl };
  try {
    const account = await (createProvider("hosted", { projectRoot, getEnvironment: async () => env }) as HostedProvider).account();
    return { state: "ok", ...account, tokenSource: source, address, manageUrl };
  } catch (error) {
    if (error instanceof HostedError) return { state: "refused", code: error.code, message: error.message, tokenSource: source, address, manageUrl };
    return { state: "unreachable", message: "Notched Hosted could not be reached.", tokenSource: source, address, manageUrl };
  }
}

async function tokenSource(projectRoot: string): Promise<TokenSource> {
  const sources = await describeProviderSettings(projectRoot);
  return sourceWithPlugin(sources.NOTCHED_HOSTED_TOKEN, "NOTCHED_HOSTED_TOKEN", await readPluginState()) as TokenSource;
}

function elsewhere(source: TokenSource): string {
  if (source === "project") return "This project's own .env.local holds the Notched token; remove NOTCHED_HOSTED_TOKEN there.";
  if (source === "environment") return "The Notched token is set in the environment; unset NOTCHED_HOSTED_TOKEN where it is set.";
  return "The Notched plugin holds the token; change it in Claude Code: /plugin, then Notched, then Configure options.";
}

/** Where the account is managed: notched.dev for the public service, else that server's own /account. */
function manageAddress(address: string): string {
  try {
    if (!address || address === HOSTED_DEFAULT_URL) return "https://notched.dev/account";
    return new URL("/account", new URL(address).origin).toString();
  } catch {
    return "https://notched.dev/account";
  }
}

type Opener = (url: string) => Promise<boolean>;
let opener: Opener = defaultOpener;
/** For tests: open nothing, record instead. */
export function setBrowserOpener(next: Opener | null): void { opener = next ?? defaultOpener; }
function openInBrowser(url: string): Promise<boolean> { return opener(url); }

// No shell: on Windows `cmd /c start` would read the query's & as a command separator, so the URL handler is called
// directly. The address is built here (https, or http to this machine) and never comes from a page.
function defaultOpener(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    const [command, args] = process.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
      : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
    try {
      const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
      child.once("error", () => resolve(false));
      child.once("spawn", () => { child.unref(); resolve(true); });
    } catch {
      resolve(false);
    }
  });
}

/** For tests: forget sign-ins in progress. */
export function clearPendingSignIns(): void { pending.clear(); lastSignIn = null; }
