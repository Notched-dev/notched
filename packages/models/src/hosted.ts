import { loadProviderEnvironment } from "./env.js";
import { requestWithTimeout } from "./openrouter.js";
import type { ModelCallInput, ModelCallResult, ModelProvider, ProviderEnvironment } from "./types.js";

/**
 * Notched Hosted, API v1: the open client's side of the contract. The server is a
 * separate, private service that holds the model keys and picks the model; nothing here depends on how it works.
 *
 * - The client names a kind (`fast`, `balanced`, `strong`) and, when it knows, the Profile step (`profile`: id, exact
 *   MAJOR.MINOR version, step id) so the server can pick the Profile's model; never a model. The response's
 *   `modelFrom` says whether the server used the Profile's model (`profile`) or its default for the kind (`kind`).
 * - The client says which Notched step is calling
 *   (`role`), which the server uses for its usage report and limits, never to change the answer.
 * - A call returns the answer and the call's share of the period's allowance. No model id, no tokens, no money:
 *   `allowanceShare` is a share of a plan, like a subscription's usage bar, and the client never turns it into money.
 * - The token is the user's secret: it is read at call time like every key and never logged or recorded.
 */
/** The public API's address. `NOTCHED_HOSTED_URL` overrides it (for testing against another server). */
export const HOSTED_DEFAULT_URL: string | undefined = "https://api.notched.dev/v1";
export const HOSTED_KINDS = ["fast", "balanced", "strong"] as const;
export type HostedKind = (typeof HOSTED_KINDS)[number];
export const HOSTED_ROLES = ["triage", "council-member", "council-judge", "supervisor-review", "supervisor-look", "evaluator"] as const;
export type HostedRole = (typeof HOSTED_ROLES)[number];

export const HOSTED_LIMITS = { maxMessages: 64, maxTotalChars: 400_000, maxOutputTokens: 8_000, maxTimeoutMs: 120_000 } as const;

export interface HostedCallRequest {
  role: HostedRole;
  kind: HostedKind;
  /** The Profile step this call serves; left out when any part is unknown or malformed. */
  profile?: { id: string; version: string; step: string };
  messages: { role: "system" | "user" | "assistant"; content: string }[];
  jsonSchema?: { name: string; schema: Record<string, unknown>; strict?: boolean };
  maxOutputTokens: number;
  timeoutMs: number;
}
export interface HostedAllowance { callShare: number; periodUsed: number; periodEndsAt: string }
export interface HostedCallResponse { answer: string; finishReason?: string; modelFrom?: "profile" | "kind"; allowance: HostedAllowance }

const PROFILE_ID = /^[a-z0-9][a-z0-9._\/-]{0,63}$/;
const PROFILE_VERSION = /^\d{1,4}\.\d{1,4}$/;
const PROFILE_STEP = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** The `profile` field for a call, or undefined when the step is unknown or any part would be rejected. */
export function hostedProfileField(step: ModelCallInput["profileStep"]): HostedCallRequest["profile"] {
  if (!step || typeof step.profileId !== "string" || typeof step.version !== "string" || typeof step.step !== "string") return undefined;
  if (!PROFILE_ID.test(step.profileId) || !PROFILE_VERSION.test(step.version) || !PROFILE_STEP.test(step.step)) return undefined;
  return { id: step.profileId, version: step.version, step: step.step };
}
export interface HostedAllowanceResponse { plan: string; periodUsed: number; periodEndsAt: string }
/** The account a token belongs to, for Desktop's Account screen. */
export interface HostedAccountResponse extends HostedAllowanceResponse { account: { name: string }; token: { label: string } }
export type HostedErrorCode =
  | "token-invalid" | "allowance-used" | "too-large" | "rate-limited" | "upstream-failed" | "unavailable"
  | "invalid-request" | "not-found" | "invalid-grant";

export function isHostedKind(value: unknown): value is HostedKind {
  return typeof value === "string" && (HOSTED_KINDS as readonly string[]).includes(value);
}

/** A refusal from Notched Hosted, with the server's readable message. Never carries the token or prompt text. */
export class HostedError extends Error {
  constructor(readonly status: number, readonly code: HostedErrorCode | "unexpected", message: string, readonly periodEndsAt?: string, readonly retryAfterMs?: number) {
    super(message);
    this.name = "HostedError";
  }
  /** A refusal that will not go away by retrying now: preflight should fail on it rather than call again. */
  get blocking(): boolean { return this.code === "token-invalid" || this.code === "allowance-used"; }
}

export interface HostedOptions {
  projectRoot?: string;
  getEnvironment?: () => Promise<ProviderEnvironment>;
  fetch?: typeof globalThis.fetch;
  /** The client's version for the `Notched-Client` header. */
  clientVersion?: string;
  /** Waits before the one retry after `429`; tests pass a fake. */
  sleep?: (ms: number) => Promise<void>;
}

/** Longest wait Notched accepts before its one retry after `429`; a longer one fails the step instead. */
const MAX_RETRY_WAIT_MS = 10_000;

export class HostedProvider implements ModelProvider {
  readonly id = "hosted";
  private readonly fetchImpl: typeof globalThis.fetch;
  constructor(private readonly options: HostedOptions = {}) { this.fetchImpl = options.fetch ?? globalThis.fetch; }

  async complete(input: ModelCallInput): Promise<ModelCallResult> {
    if (!isHostedKind(input.model)) throw new Error(`Notched Hosted takes a kind, not a model: use fast, balanced or strong (got '${clip(input.model)}').`);
    if (!input.purpose) throw new Error("Notched Hosted needs to know which Notched step is calling; this call did not say.");
    const { baseUrl, token } = await this.settings();
    const profile = hostedProfileField(input.profileStep);
    const request: HostedCallRequest = {
      role: input.purpose,
      kind: input.model,
      ...(profile ? { profile } : {}),
      messages: input.messages,
      ...(input.jsonSchema ? { jsonSchema: input.jsonSchema } : {}),
      maxOutputTokens: Math.min(input.maxOutputTokens, HOSTED_LIMITS.maxOutputTokens),
      timeoutMs: Math.min(input.timeoutMs, HOSTED_LIMITS.maxTimeoutMs),
    };
    const send = () => requestWithTimeout(this.fetchImpl, `${baseUrl}/calls`, { method: "POST", headers: this.headers(token, true), body: JSON.stringify(request) }, input.timeoutMs, input.signal);
    let response = await send();
    if (response.status === 429) {
      const refusal = await readError(response);
      if (refusal.retryAfterMs === undefined || refusal.retryAfterMs > MAX_RETRY_WAIT_MS || input.signal?.aborted) throw refusal;
      await (this.options.sleep ?? sleep)(refusal.retryAfterMs);
      response = await send();
    }
    if (!response.ok) throw await readError(response);
    const body: unknown = await response.json().catch(() => null);
    if (!isRecord(body) || typeof body.answer !== "string" || !isAllowance(body.allowance)) throw new Error("Notched Hosted returned an invalid response.");
    return {
      answer: body.answer,
      usage: { allowanceShare: body.allowance.callShare },
      modelId: input.model,
      providerId: this.id,
      ...(typeof body.finishReason === "string" ? { finishReason: body.finishReason } : {}),
      ...(body.modelFrom === "profile" || body.modelFrom === "kind" ? { hostedModelFrom: body.modelFrom } : {}),
    };
  }

  /**
   * Yes/no questions answered by Jev on Notched Hosted (`POST /v1/decide`), for a signed-in user without their own Jev
   * key. Answers are probabilities of yes. Throws HostedError: `unavailable` (503) means Hosted has no Jev right now,
   * and the caller should ask a model instead.
   */
  async decide(input: { role: "triage" | "supervisor-look" | "evaluator"; state: unknown; questions: Record<string, string>; timeoutMs: number; signal?: AbortSignal }): Promise<{ probabilities: Record<string, number>; allowanceShare: number }> {
    const { baseUrl, token } = await this.settings();
    const timeoutMs = Math.min(input.timeoutMs, 30_000);
    const response = await requestWithTimeout(this.fetchImpl, `${baseUrl}/decide`, { method: "POST", headers: this.headers(token, true), body: JSON.stringify({ role: input.role, state: input.state, questions: input.questions, timeoutMs }) }, input.timeoutMs, input.signal);
    if (!response.ok) throw await readError(response);
    const body: unknown = await response.json().catch(() => null);
    if (!isRecord(body) || !isRecord(body.probabilities) || !isAllowance(body.allowance)) throw new Error("Notched Hosted returned an invalid decision.");
    const probabilities: Record<string, number> = {};
    for (const id of Object.keys(input.questions)) {
      const value = body.probabilities[id];
      if (typeof value !== "number" || !(value >= 0 && value <= 1)) throw new Error(`Notched Hosted gave no valid answer to question '${id}'.`);
      probabilities[id] = value;
    }
    return { probabilities, allowanceShare: body.allowance.callShare };
  }

  /** This period's use of the plan, for status, doctor and Desktop when they are shown. Throws HostedError on refusal. */
  async allowance(timeoutMs = 5_000): Promise<HostedAllowanceResponse> {
    const { baseUrl, token } = await this.settings();
    const response = await requestWithTimeout(this.fetchImpl, `${baseUrl}/allowance`, { method: "GET", headers: this.headers(token, false) }, timeoutMs);
    if (!response.ok) throw await readError(response);
    const body: unknown = await response.json().catch(() => null);
    if (!isRecord(body) || typeof body.plan !== "string" || !isShare(body.periodUsed) || !isTime(body.periodEndsAt)) throw new Error("Notched Hosted returned an invalid allowance.");
    return { plan: body.plan, periodUsed: body.periodUsed, periodEndsAt: body.periodEndsAt };
  }

  /** Who this token belongs to, the plan and this period's use. Throws HostedError on refusal. */
  async account(timeoutMs = 5_000): Promise<HostedAccountResponse> {
    const { baseUrl, token } = await this.settings();
    const response = await requestWithTimeout(this.fetchImpl, `${baseUrl}/account`, { method: "GET", headers: this.headers(token, false) }, timeoutMs);
    if (!response.ok) throw await readError(response);
    const body: unknown = await response.json().catch(() => null);
    if (!isRecord(body) || !isRecord(body.account) || typeof body.account.name !== "string" || typeof body.plan !== "string" || !isShare(body.periodUsed) || !isTime(body.periodEndsAt) || !isRecord(body.token) || typeof body.token.label !== "string") {
      throw new Error("Notched Hosted returned an invalid account.");
    }
    return { account: { name: clip(body.account.name, 120) }, plan: clip(body.plan, 60), periodUsed: body.periodUsed, periodEndsAt: body.periodEndsAt, token: { label: clip(body.token.label, 120) } };
  }

  /** Revokes the token in use (sign out). A token the server no longer accepts counts as revoked. */
  async revokeToken(timeoutMs = 5_000): Promise<void> {
    const { baseUrl, token } = await this.settings();
    const response = await requestWithTimeout(this.fetchImpl, `${baseUrl}/token`, { method: "DELETE", headers: this.headers(token, false) }, timeoutMs);
    if (response.ok || response.status === 401) return;
    throw await readError(response);
  }

  private async settings(): Promise<{ baseUrl: string; token: string }> {
    const env = await (this.options.getEnvironment?.() ?? loadProviderEnvironment(this.options.projectRoot));
    if (!env.NOTCHED_HOSTED_TOKEN) throw new HostedError(401, "token-invalid", "NOTCHED_HOSTED_TOKEN is not configured.");
    return { baseUrl: hostedBaseUrl(env), token: env.NOTCHED_HOSTED_TOKEN };
  }

  private headers(token: string, json: boolean): Record<string, string> {
    return { Authorization: `Bearer ${token}`, "Notched-Client": `notched/${this.options.clientVersion ?? "dev"}`, ...(json ? { "Content-Type": "application/json" } : {}) };
  }
}

/**
 * The API's base URL: `NOTCHED_HOSTED_URL` when set, else the public one once there is one. Only
 * https is accepted, except for this machine, so a token is never sent in the clear.
 */
export function hostedBaseUrl(env: ProviderEnvironment): string {
  const raw = env.NOTCHED_HOSTED_URL ?? HOSTED_DEFAULT_URL;
  if (!raw) throw new Error("NOTCHED_HOSTED_URL is not configured (Notched Hosted's address comes with your token).");
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error("NOTCHED_HOSTED_URL is not a valid URL."); }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) throw new Error("NOTCHED_HOSTED_URL must use https (http only for localhost).");
  if (url.username || url.password || url.search || url.hash) throw new Error("NOTCHED_HOSTED_URL must not carry credentials, a query or a fragment.");
  return url.toString().replace(/\/+$/, "");
}

/**
 * Where Desktop sends the browser to connect this computer to an account: `/connect` on the API's own origin (the
 * server forwards it to the site). PKCE (S256) ties the one-time code to this Desktop.
 */
export function hostedConnectUrl(baseUrl: string, params: { redirectUri: string; state: string; codeChallenge: string; device: string }): string {
  const url = new URL("/connect", new URL(baseUrl).origin);
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("state", params.state);
  url.searchParams.set("code_challenge", params.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("device", params.device.slice(0, 60));
  return url.toString();
}

/** Trades the one-time code from `/connect` for a token. The token is returned to be saved, never logged. */
export async function exchangeHostedConnectCode(baseUrl: string, input: { code: string; codeVerifier: string; redirectUri: string }, options: { fetch?: typeof globalThis.fetch; timeoutMs?: number } = {}): Promise<{ token: string; label: string }> {
  const response = await requestWithTimeout(options.fetch ?? globalThis.fetch, `${baseUrl}/connect/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code: input.code, code_verifier: input.codeVerifier, redirect_uri: input.redirectUri }),
  }, options.timeoutMs ?? 10_000);
  if (!response.ok) throw await readError(response);
  const body: unknown = await response.json().catch(() => null);
  if (!isRecord(body) || typeof body.token !== "string" || body.token.length < 16 || /\s/.test(body.token) || typeof body.label !== "string") throw new Error("Notched Hosted returned an invalid token response.");
  return { token: body.token, label: clip(body.label, 120) };
}

async function readError(response: Response): Promise<HostedError> {
  const body: unknown = await response.json().catch(() => null);
  const error = isRecord(body) && isRecord(body.error) ? body.error : undefined;
  const code = typeof error?.code === "string" ? error.code as HostedErrorCode : "unexpected";
  const fallback = response.status === 401 ? "The Notched Hosted token was not accepted." : `Notched Hosted request failed with HTTP ${response.status}.`;
  const message = typeof error?.message === "string" && error.message.length > 0 ? clip(error.message, 300) : fallback;
  const periodEndsAt = isTime(error?.periodEndsAt) ? error.periodEndsAt : undefined;
  const retryAfterMs = typeof error?.retryAfterMs === "number" && Number.isFinite(error.retryAfterMs) && error.retryAfterMs >= 0 ? error.retryAfterMs : undefined;
  return new HostedError(response.status, code, message, periodEndsAt, retryAfterMs);
}

function isAllowance(value: unknown): value is HostedAllowance {
  return isRecord(value) && isShare(value.callShare) && isShare(value.periodUsed) && isTime(value.periodEndsAt);
}
// A share above 1 is possible for the period (the last call may overshoot); never negative.
function isShare(value: unknown): value is number { return typeof value === "number" && Number.isFinite(value) && value >= 0; }
function isTime(value: unknown): value is string { return typeof value === "string" && !Number.isNaN(Date.parse(value)); }
function isRecord(value: unknown): value is Record<string, any> { return typeof value === "object" && value !== null && !Array.isArray(value); }
function clip(value: string, max = 60): string { return value.length > max ? `${value.slice(0, max)}…` : value; }
function sleep(ms: number): Promise<void> { return new Promise((resolve) => { setTimeout(resolve, ms).unref(); }); }
