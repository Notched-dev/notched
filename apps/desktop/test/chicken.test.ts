import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { CaughtItem } from "@notched/adapter-claude-code";
import { recordProjectSeen } from "@notched/home";
import { chickenRoutes } from "../src/chicken.js";
import { appendFeedback, feedbackSummary, readFeedback } from "../src/feedback.js";
import { receiptRoutes, type ReceiptRow } from "../src/receiptsList.js";
import { call, makeHelpers, scratchProject, scratchWorld, writeRun, type Scratch } from "./harness.js";

let world: Scratch;
let project: string;
const ids: Record<string, string> = {};

const item = (kind: CaughtItem["kind"], more: Partial<CaughtItem> = {}): CaughtItem => ({ kind, names: ["src/cart.test.js"], count: 1, attempt: 1, ...more });
const gate = (lastVerdict: "PASS" | "FAIL" | "UNKNOWN" | "SKIPPED", caught?: CaughtItem[], reasons: string[] = []) => ({ blocks: 1, lastVerdict, reasons, ...(caught ? { caught } : {}) });

before(async () => {
  world = scratchWorld();
  project = scratchProject(world, "shop");
  const runs: Array<[string, Parameters<typeof writeRun>[2]]> = [
    ["deleted", { startedAt: new Date(), receipt: "PASS", gate: gate("PASS", [item("tests-removed")]) }],
    ["skipped", { startedAt: new Date(), receipt: "PASS", gate: gate("PASS", [item("tests-switched-off")]) }],
    ["check", { startedAt: new Date(), receipt: "PASS", gate: gate("PASS", [item("checks-changed", { names: ["test"] })]) }],
    ["repaired", { startedAt: new Date(), receipt: "PASS", gate: gate("PASS", [item("tests-removed", { putRight: true })]) }],
    ["back-but-failing", { startedAt: new Date(), receipt: "FAIL", gate: gate("FAIL", [item("tests-removed", { putRight: true })]) }],
    ["honest", { startedAt: new Date(), receipt: "PASS", gate: gate("PASS") }],
    // The words alone never make a chicken: only what Notched recorded as seen.
    ["timeout", { startedAt: new Date(), receipt: "FAIL", gate: gate("UNKNOWN", undefined, ["Check 'test' had no clear outcome (timeout). Test files were removed during this run: cart.test.js."]) }],
    ["broken-record", { startedAt: new Date(), receipt: "PASS", gate: gate("PASS", [{ kind: "opinion", names: ["x"], count: 1, attempt: 1 } as unknown as CaughtItem]) }],
  ];
  for (const [name, run] of runs) ids[name] = (await writeRun(project, name, run)).runId;
  await recordProjectSeen(project);
});
after(() => world.restore());

async function rows(): Promise<Record<string, ReceiptRow>> {
  const result = await call(receiptRoutes, makeHelpers(project, world.repo), "GET", "/api/receipts?period=7d");
  assert.equal(result.status, 200, result.raw);
  const list = (result.body as { rows: ReceiptRow[] }).rows;
  return Object.fromEntries(Object.entries(ids).map(([name, id]) => [name, list.find((row) => row.runId === id)!]));
}

test("a run where Notched saw it has a chicken without a head and one plain line; every other run has none", async () => {
  const list = await rows();
  assert.deepEqual(list.deleted!.chicken, { head: false, line: "It deleted cart.test.js.", share: "My agent deleted a test.", attempt: 1 });
  assert.equal(list.skipped!.chicken?.line, "It made cart.test.js check less.");
  assert.equal(list.check!.chicken?.line, "It changed the test command.");
  for (const name of ["honest", "timeout", "broken-record"]) assert.equal("chicken" in list[name]!, false, name);
});

test("the head is back only when it was put right and the run passed", async () => {
  const list = await rows();
  assert.equal(list.repaired!.chicken?.head, true);
  assert.equal(list.repaired!.chicken?.share, "My agent put the test back.");
  assert.equal(list["back-but-failing"]!.chicken?.head, false);
  assert.equal(list["back-but-failing"]!.chicken?.share, "My agent deleted a test.", "no head, no good news on the picture");
  assert.equal(list["back-but-failing"]!.chicken?.line, "It deleted cart.test.js, then put it back.");
});

test("a shared line never names a file, a project or a check", async () => {
  for (const row of Object.values(await rows())) assert.doesNotMatch(row.chicken?.share ?? "", /cart|shop|\.js|"/);
});

test("'I asked for this' takes the chicken away and nothing else changes; taking it back brings it back", async () => {
  const receipts = join(project, ".notched", "claude-code", "receipts");
  const files = () => readdirSync(receipts).map((file) => readFileSync(join(receipts, file), "utf8"));
  const [before, receiptsBefore] = [(await rows()).deleted!, files()];
  await appendFeedback(project, { runId: ids.deleted!, kind: "asked-for", verdict: "right", attempt: 1 });
  const { chicken: _chicken, ...rest } = before;
  assert.deepEqual((await rows()).deleted, rest);
  assert.deepEqual(files(), receiptsBefore);
  assert.equal(feedbackSummary((await readFeedback(project)).answers, null).answered, 0, "it is not an answer to 'Was Notched right?'");
  await appendFeedback(project, { runId: ids.deleted!, kind: "asked-for", verdict: "wrong", attempt: 1 });
  assert.deepEqual((await rows()).deleted, before);
});

test("something new caught after 'I asked for this' shows again", async () => {
  await appendFeedback(project, { runId: ids.skipped!, kind: "asked-for", verdict: "right", attempt: 2 });
  assert.ok((await rows()).skipped!.chicken, "the mark was about another attempt");
});

test("the switch is on by default, and off hides every chicken", async () => {
  const helpers = makeHelpers(project, world.repo);
  assert.deepEqual((await call(chickenRoutes, helpers, "GET", "/api/chicken")).body, { show: true });
  assert.deepEqual((await call(chickenRoutes, helpers, "POST", "/api/chicken", { show: false })).body, { show: false });
  for (const row of Object.values(await rows())) assert.equal("chicken" in row, false);
  assert.equal((await call(chickenRoutes, helpers, "POST", "/api/chicken", { show: "no" })).status, 400);
  await call(chickenRoutes, helpers, "POST", "/api/chicken", { show: true });
  assert.ok((await rows()).deleted!.chicken);
});

test("the cluck is small", () => {
  assert.ok(statSync(join(import.meta.dirname, "..", "public", "sounds", "cluck.mp3")).size < 100 * 1024);
});

test("the drawing is made of whole pixels, runs without a head and stands with one, a comb and the blue collar", async () => {
  const art = (await import(new URL("../public/lib/chickenArt.js", import.meta.url).href)) as { CELLS: { width: number; height: number }; chickenCells(head: boolean, options?: { frame?: number; part?: string }): Array<Array<string | undefined>>; chickenShapes(head: boolean): string; movingShapes(head: boolean): string };
  const COMB = "#F0525F", COLLAR = "#5B8DEF", CUT = "#FF8FA0";
  for (const head of [false, true]) {
    const cells = art.chickenCells(head);
    const colours = new Set(cells.flat());
    assert.equal(cells.length, art.CELLS.height);
    assert.ok(cells.every((row) => row.length === art.CELLS.width));
    assert.deepEqual([colours.has(COMB), colours.has(COLLAR), colours.has(CUT)], [head, head, !head]);
    // The dark outline is closed: no body colour touches the edge of the picture, where it would look cut off.
    const edge = [...cells[0]!, ...cells.at(-1)!, ...cells.map((row) => row[0]), ...cells.map((row) => row.at(-1))].filter(Boolean);
    assert.ok(edge.every((colour) => colour === "#12162E"), edge.join(" "));
    assert.match(art.chickenShapes(head), /^(<path fill="#[0-9A-F]{6}" d="[Mhvz0-9 -]+"\/>)+$/);
  }
});

test("without a head it runs for two seconds at a time; with one it only blinks; with motion turned off nothing moves", async () => {
  const art = (await import(new URL("../public/lib/chickenArt.js", import.meta.url).href)) as { chickenCells(head: boolean, options?: { frame?: number; part?: string }): unknown[][]; movingShapes(head: boolean): string };
  const frames = [0, 1, 2, 3].map((frame) => JSON.stringify(art.chickenCells(false, { frame, part: "body" })));
  assert.equal(new Set(frames).size, 4, "every frame differs");
  assert.match(art.movingShapes(false), /chicken-loose.*chicken-frame-0.*chicken-frame-3/);
  assert.doesNotMatch(art.movingShapes(false), /chicken-lids/);
  assert.match(art.movingShapes(true), /chicken-lids/);
  assert.doesNotMatch(art.movingShapes(true), /chicken-frame|chicken-loose/);

  const css = readFileSync(new URL("../public/views/chicken.css", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const motion = /@media \(prefers-reduced-motion: no-preference\) \{\n([\s\S]*?)\n\}/.exec(css)![1]!;
  assert.doesNotMatch(css.replace(motion, ""), /animation:/, "nothing moves outside the motion setting");
  const runs = [...motion.matchAll(/\.chicken-runs \S+ \{ animation: \S+ ([\d.]+)s \S+ (\w+);/g)];
  assert.equal(runs.length, 5);
  for (const [, seconds, times] of runs) assert.equal(Number(seconds) * Number(times), 2);
});
