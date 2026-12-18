import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readProjectNotes, recordProjectNotes } from "@notched/home";
import { projectNotesRoutes } from "../src/projectNotesView.js";

test("the Notes screen lists a project's notes and forgets one only after a preview and confirm", async () => {
  const project = mkdtempSync(join(tmpdir(), "notched-notes-view-"));
  try {
    await recordProjectNotes(project, [
      { kind: "check", key: "test", source: "run-1", text: "'test' takes about 4 s" },
      { kind: "hotspot", key: "src/cart.js", source: "run-1", text: "src/cart.js: failing test output pointed here in 1 run" },
    ]);
    const plans = new Map<string, unknown>();
    let sent: { status: number; payload: any } | undefined;
    const helpers = {
      projectRoot: project, notchedRoot: project,
      readJsonBody: async (request: any) => request.body,
      sendJson: (_response: unknown, status: number, payload: unknown) => { sent = { status, payload }; },
      fail: (status: number, message: string): never => { throw Object.assign(new Error(message), { status }); },
      previews: { remember: (_kind: string, plan: unknown) => { plans.set("t1", plan); return "t1"; }, take: (_kind: string, token: string) => { const plan = plans.get(token); plans.delete(token); return plan; } },
    };
    const call = (path: string, method = "GET", body?: unknown) => projectNotesRoutes(new URL(`http://127.0.0.1${path}`), method, { body } as never, {} as never, helpers as never);

    assert.equal(await call("/api/project-notes"), true);
    assert.deepEqual(sent!.payload.notes.map((note: any) => [note.id, note.shownToModels]), [["check:test", true], ["hotspot:src/cart.js", false]]);
    await assert.rejects(call("/api/project-notes/forget/apply", "POST", { token: "t1", confirm: true }), /Preview again/);
    await call("/api/project-notes/forget/preview", "POST", { id: "check:test" });
    assert.equal(sent!.payload.text, "'test' takes about 4 s");
    await assert.rejects(call("/api/project-notes/forget/apply", "POST", { token: "t1" }), /confirm:true/);
    await call("/api/project-notes/forget/apply", "POST", { token: "t1", confirm: true });
    assert.deepEqual(sent!.payload.notes.map((note: any) => note.id), ["hotspot:src/cart.js"]);
    assert.deepEqual((await readProjectNotes(project)).map((note) => note.id), ["hotspot:src/cart.js"]);
    await assert.rejects(call("/api/project-notes?project=C:/somewhere-else"), /projects Notched has run in/);
    await recordProjectNotes(project, [{ kind: "correction", key: "abc", source: "run-2", text: "Never push to main.", suggested: true }]);
    await call("/api/project-notes");
    assert.equal(sent!.payload.notes.find((note: any) => note.id === "correction:abc").shownToModels, false);
    await call("/api/project-notes/keep/preview", "POST", { id: "correction:abc" });
    await call("/api/project-notes/keep/apply", "POST", { token: "t1", confirm: true });
    const kept = sent!.payload.notes.find((note: any) => note.id === "correction:abc");
    assert.deepEqual([kept.suggested, kept.byYou, kept.shownToModels], [false, true, true]);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});
