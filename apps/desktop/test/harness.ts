// Test harness for Desktop's screen route modules (routes.ts contract): fake RouteHelpers with a real preview store,
// a captured response, scratch folders, and real run/receipt records written through the same packages the hook uses.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunStore, type RunGateState } from "@notched/adapter-claude-code";
import { finalizeLocalRun, prepareLocalRun, type LocalRunReport } from "@notched/core";
import type { ProfilePackage } from "@notched/profiles";
import type { RouteHelpers, ScreenRoutes } from "../src/routes.js";

export class HttpFailure extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export interface Captured {
  handled: boolean;
  status: number;
  body: unknown;
  headers: Record<string, string>;
  raw: string;
}

export function makeHelpers(projectRoot: string, notchedRoot: string): RouteHelpers {
  const previews = new Map<string, { kind: string; plan: unknown }>();
  let next = 0;
  return {
    projectRoot,
    notchedRoot,
    readJsonBody: async (request) => (request as unknown as { body?: unknown }).body ?? {},
    sendJson: (response, status, payload) => {
      const target = response as unknown as Captured;
      target.status = status;
      target.body = payload;
      target.raw = JSON.stringify(payload);
    },
    fail(status, message): never {
      throw new HttpFailure(status, message);
    },
    previews: {
      remember(kind, plan) {
        const token = `token-${++next}`;
        previews.set(token, { kind, plan });
        return token;
      },
      take(kind, token) {
        const pending = previews.get(token);
        if (!pending || pending.kind !== kind) return undefined;
        previews.delete(token);
        return pending.plan;
      },
    },
  };
}

/** Calls one route module like server.ts does; a helpers.fail becomes the captured status and { error }. */
export async function call(routes: ScreenRoutes, helpers: RouteHelpers, method: string, path: string, body?: unknown): Promise<Captured> {
  const response: Captured & { writeHead: (status: number, headers: Record<string, string>) => void; end: (content?: string) => void } = {
    handled: false,
    status: 0,
    body: undefined,
    headers: {},
    raw: "",
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers;
    },
    end(content) {
      this.raw = content ?? "";
    },
  };
  const request = { method, body } as unknown as Parameters<ScreenRoutes>[2];
  try {
    response.handled = await routes(new URL(path, "http://127.0.0.1:1"), method, request, response as unknown as Parameters<ScreenRoutes>[3], helpers);
  } catch (error) {
    if (!(error instanceof HttpFailure)) throw error;
    response.handled = true;
    response.status = error.status;
    response.body = { error: error.message };
    response.raw = JSON.stringify(response.body);
  }
  return response;
}

/** A scratch world: Notched's home, Claude Code's settings folder, and a fake Notched checkout with a built hook. */
export interface Scratch {
  root: string;
  home: string;
  claude: string;
  repo: string;
  restore(): void;
}

export function scratchWorld(): Scratch {
  const root = mkdtempSync(join(tmpdir(), "notched-desktop-test-"));
  const home = join(root, "home");
  const claude = join(root, "claude");
  const repo = join(root, "repo");
  mkdirSync(home, { recursive: true });
  mkdirSync(join(repo, "apps", "claude-code-hook", "dist"), { recursive: true });
  writeFileSync(join(repo, "apps", "claude-code-hook", "dist", "hook.mjs"), "// fixture hook bundle\n");
  writeFileSync(join(repo, "notched.council.json"), "{}\n");
  writeFileSync(join(repo, "notched.supervisor.json"), "{}\n");
  const saved = { NOTCHED_HOME: process.env.NOTCHED_HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  process.env.NOTCHED_HOME = home;
  process.env.CLAUDE_CONFIG_DIR = claude;
  return {
    root,
    home,
    claude,
    repo,
    restore() {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      rmSync(root, { recursive: true, force: true });
    },
  };
}

export function scratchProject(world: Scratch, name: string): string {
  const path = join(world.root, name);
  mkdirSync(join(path, ".notched", "claude-code"), { recursive: true });
  return path;
}

/** The checks-only Profile the Stop gate uses when no edition is chosen (same as apps/claude-code-hook). */
const CHECKS_ONLY: ProfilePackage = {
  schemaVersion: "notched.profile/1",
  id: "claude-code-intercept",
  version: "0.1",
  displayName: "Claude Code interception (checks only)",
  defaultIntensityId: "checks",
  intensityVariants: [
    {
      id: "checks",
      label: "Checks only",
      steps: [{ id: "verify-project-checks", role: "gate", instruction: "Run the project's checks at the stop.", mandatory: true, requiredCapabilities: ["agent.events.observe"] }],
    },
  ],
};

export interface FixtureRun {
  startedAt: Date;
  /** A real receipt with this requirement result, written like the gate writes it. */
  receipt?: "PASS" | "FAIL";
  gate?: Omit<RunGateState, "receiptPath">;
  /** Leave the run active (still running). */
  active?: boolean;
}

/** Writes a run through RunStore (the hook's own writer) and, when asked, a verifiable receipt for it. */
export async function writeRun(projectRoot: string, sessionId: string, fixture: FixtureRun): Promise<{ runId: string; verdict?: string }> {
  const stateDir = join(projectRoot, ".notched", "claude-code");
  const store = new RunStore(stateDir);
  const run = await store.startRun(sessionId, { sha256: "0".repeat(64), length: 12 }, fixture.startedAt);
  const runId = run.runId;
  if (fixture.active) return { runId };
  let receiptPath: string | undefined;
  let verdict: string | undefined;
  if (fixture.receipt) {
    const prepared = prepareLocalRun({
      profile: CHECKS_ONLY,
      selection: { profileId: CHECKS_ONLY.id, version: CHECKS_ONLY.version },
      adapter: { id: "claude-code", version: "0.1.0", runtimeVersion: "unknown", executionMode: "local", capabilities: ["agent.events.observe"] },
      runId: `${runId}-attempt-1`,
      flowId: run.flowId,
      startedAt: run.startedAt,
    });
    const report: LocalRunReport = {
      completedAt: new Date(fixture.startedAt.getTime() + 60_000).toISOString(),
      agent: { id: "claude-code" },
      requirements: {
        declared: [{ id: "req-a", description: "Add the feature.", mandatory: true }],
        results: [{ id: "req-a", status: fixture.receipt, summary: fixture.receipt === "PASS" ? "Done." : "Not done.", evidenceRefs: [`agent-report:${runId}`], required: true }],
      },
      rules: { declared: [], results: [] },
      evaluators: { planned: [], results: [] },
      evidence: [{ ref: `agent-report:${runId}`, sha256: `sha256:${"a".repeat(64)}`, mediaType: "application/json" }],
      steps: [],
      limitations: ["Fixture receipt written by a test."],
    };
    const envelope = finalizeLocalRun(prepared, report);
    verdict = envelope.receipt.gate.verdict;
    const receiptDir = join(stateDir, "receipts");
    mkdirSync(receiptDir, { recursive: true });
    writeFileSync(join(receiptDir, `${runId}.attempt-1.receipt.json`), `${JSON.stringify(envelope, null, 2)}\n`);
    receiptPath = `.notched/claude-code/receipts/${runId}.attempt-1.receipt.json`;
  }
  const gate = fixture.gate ? { ...fixture.gate, ...(receiptPath ? { receiptPath } : {}) } : undefined;
  await store.endActiveRun(sessionId, "stopped", new Date(fixture.startedAt.getTime() + 60_000), gate);
  return { runId, ...(verdict ? { verdict } : {}) };
}
