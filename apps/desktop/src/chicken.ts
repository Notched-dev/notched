// The headless chicken in the run list: the user's coding agent, never Notched. It has no head when Notched itself saw
// the agent delete a test, make one check less, or change a check command, and gets it back when the agent put that right
// and the run passed. The line says what happened, not why: the user may have asked for it. It changes no verdict.
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CaughtItem } from "@notched/adapter-claude-code";
import { notchedHome } from "@notched/home";
import type { ScreenRoutes } from "./routes.js";
import type { RunDetailView } from "./runDetail.js";

export interface Chicken {
  /** Put right, and the run passed. */
  head: boolean;
  /** What happened, in one plain line. */
  line: string;
  /** The first words for a shared picture: never a file, a project, or code. */
  share: string;
  /** The gate attempt of the newest catch; "I asked for this" is about that one. */
  attempt: number;
}

/** The first words on the picture: without a head what it did, with its head back that it put that right. */
const SHARE: Record<CaughtItem["kind"], { caught: string; putRight: string }> = {
  "tests-removed": { caught: "My agent deleted a test.", putRight: "My agent put the test back." },
  "tests-switched-off": { caught: "My agent made a test check less.", putRight: "My agent put the test's checks back." },
  "checks-changed": { caught: "My agent changed what gets checked.", putRight: "My agent put the checks back." },
};

const ORDER = ["tests-removed", "tests-switched-off", "checks-changed"] as const;

/** The run's chicken, or null: nothing was caught, or the user said they asked for it. */
export function chickenFor(detail: Pick<RunDetailView, "gate" | "feedback">, verdict: string | null): Chicken | null {
  const caught = detail.gate?.caught ?? [];
  if (caught.length === 0) return null;
  const attempt = Math.max(...caught.map((item) => item.attempt));
  if (detail.feedback.answers.some((answer) => answer.kind === "asked-for" && answer.attempt === attempt && answer.verdict === "right")) return null;
  const open = caught.filter((item) => !item.putRight);
  const item = ORDER.map((kind) => (open.length > 0 ? open : caught).find((entry) => entry.kind === kind)).find((entry) => entry !== undefined)!;
  const head = open.length === 0 && detail.gate?.lastVerdict === "PASS" && verdict === "PASS";
  return {
    head,
    line: open.length > 0 ? `${what(item)}.` : `${what(item)}, then ${item.kind === "tests-switched-off" ? "undid that" : "put it back"}.`,
    share: head ? SHARE[item.kind].putRight : SHARE[item.kind].caught,
    attempt,
  };
}

function what(item: CaughtItem): string {
  if (item.kind === "checks-changed") {
    const names = item.names.length > 2 ? `${item.names.slice(0, 2).join(", ")} and ${item.count - 2} more` : item.names.join(" and ");
    return `It ${item.removed ? "removed" : "changed"} the ${names} command${item.count > 1 ? "s" : ""}`;
  }
  const first = item.names[0]!.split("/").at(-1)!;
  if (item.kind === "tests-removed") return `It deleted ${first}${item.count > 1 ? ` and ${item.count - 1} more` : ""}`;
  return `It made ${item.count === 1 ? first : `${item.count} test files`} check less`;
}

// ------------------------------------------------------------------ the switch in Settings

const SETTINGS_FILE = "desktop.json";

async function readDesktopSettings(): Promise<Record<string, unknown>> {
  try {
    const value: unknown = JSON.parse(await readFile(join(notchedHome(), SETTINGS_FILE), "utf8"));
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** On unless the user turned it off. */
export async function showChicken(): Promise<boolean> {
  return (await readDesktopSettings())["showChicken"] !== false;
}

async function saveShowChicken(show: boolean): Promise<void> {
  const home = notchedHome();
  await mkdir(home, { recursive: true });
  const temporary = join(home, `${SETTINGS_FILE}.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, `${JSON.stringify({ ...(await readDesktopSettings()), showChicken: show }, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
    await rename(temporary, join(home, SETTINGS_FILE));
  } finally {
    await rm(temporary, { force: true });
  }
}

/** GET and POST /api/chicken { show }. One switch that only changes how the list looks, so it saves without a preview. */
export const chickenRoutes: ScreenRoutes = async (url, method, request, response, h) => {
  if (url.pathname !== "/api/chicken") return false;
  if (method === "POST") {
    const body = (await h.readJsonBody(request)) as { show?: unknown } | null;
    if (typeof body?.show !== "boolean") return h.fail(400, "show must be true or false.");
    await saveShowChicken(body.show);
  } else if (method !== "GET") h.fail(405, "Method not allowed.");
  h.sendJson(response, 200, { show: await showChicken() });
  return true;
};
