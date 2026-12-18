// What Notched has learned about a project (machine-local project notes, see projectNotes in @notched/home), for the
// Notes screen: list them, and forget one with the usual preview-then-apply step. Never shows anything but the notes'
// own short text, which Notched wrote.
import { basename } from "node:path";
import { forgetProjectNote, identifyProject, keepProjectNote, noteShownToModels, readProjectNotes, type NoteKind } from "@notched/home";
import { resolveKnownProject } from "./receiptsList.js";
import type { RouteHelpers, ScreenRoutes } from "./routes.js";

const PREVIEW_KIND = "project-note-forget";
const KEEP_KIND = "project-note-keep";
const KIND_LABEL: Record<NoteKind, string> = { check: "Checks", drift: "Where agents drifted", hotspot: "Where checks keep failing", layout: "Layout", correction: "What you said" };

export async function readProjectNotesView(projectRoot: string) {
  const [project, notes] = await Promise.all([identifyProject(projectRoot), readProjectNotes(projectRoot)]);
  return {
    project: { path: projectRoot, name: basename(projectRoot), recognisedBy: project.by },
    stored: "on this machine only, outside the project; never sent to Notched Hosted to be kept, never in receipts",
    notes: notes.map((note) => ({ id: note.id, kind: note.kind, kindLabel: KIND_LABEL[note.kind], text: note.text, runs: note.count, firstSeen: note.firstSeen, lastSeen: note.lastSeen, byYou: note.source === "you", suggested: note.suggested === true, shownToModels: noteShownToModels(note) })),
  };
}

async function projectFrom(value: unknown, helpers: RouteHelpers): Promise<string> {
  if (value === undefined || value === null || value === "") return helpers.projectRoot;
  if (typeof value !== "string") throw helpers.fail(400, "project must be a folder path.");
  const found = await resolveKnownProject(helpers.projectRoot, value);
  if (!found) throw helpers.fail(400, "project must be one of the projects Notched has run in.");
  return found;
}

export const projectNotesRoutes: ScreenRoutes = async (url, method, request, response, helpers) => {
  if (url.pathname === "/api/project-notes" && method === "GET") {
    helpers.sendJson(response, 200, await readProjectNotesView(await projectFrom(url.searchParams.get("project"), helpers)));
    return true;
  }
  if (url.pathname === "/api/project-notes/forget/preview" && method === "POST") {
    const body = (await helpers.readJsonBody(request)) as Record<string, unknown> | null;
    const projectRoot = await projectFrom(body?.["project"], helpers);
    const id = body?.["id"];
    if (typeof id !== "string") throw helpers.fail(400, "id is required.");
    const note = (await readProjectNotes(projectRoot)).find((item) => item.id === id);
    if (!note) throw helpers.fail(404, "That note is no longer there.");
    helpers.sendJson(response, 200, { token: helpers.previews.remember(PREVIEW_KIND, { projectRoot, id }), text: note.text, change: "Notched forgets this note. Later runs may learn it again if it keeps happening." });
    return true;
  }
  if (url.pathname === "/api/project-notes/keep/preview" && method === "POST") {
    const body = (await helpers.readJsonBody(request)) as Record<string, unknown> | null;
    const projectRoot = await projectFrom(body?.["project"], helpers);
    const id = body?.["id"];
    if (typeof id !== "string") throw helpers.fail(400, "id is required.");
    const note = (await readProjectNotes(projectRoot)).find((item) => item.id === id && item.suggested);
    if (!note) throw helpers.fail(404, "That suggestion is no longer there.");
    helpers.sendJson(response, 200, { token: helpers.previews.remember(KEEP_KIND, { projectRoot, id }), text: note.text, change: "Notched keeps this as your rule for this project: the Council and Supervisor read it in every run here." });
    return true;
  }
  if (url.pathname === "/api/project-notes/keep/apply" && method === "POST") {
    const body = (await helpers.readJsonBody(request)) as Record<string, unknown> | null;
    if (body?.["confirm"] !== true || typeof body["token"] !== "string") throw helpers.fail(400, "Keeping a note needs a preview token and confirm:true.");
    const plan = helpers.previews.take(KEEP_KIND, body["token"]) as { projectRoot: string; id: string } | undefined;
    if (!plan) throw helpers.fail(400, "Unknown, expired, or already used preview token. Preview again.");
    await keepProjectNote(plan.projectRoot, plan.id);
    helpers.sendJson(response, 200, await readProjectNotesView(plan.projectRoot));
    return true;
  }
  if (url.pathname === "/api/project-notes/forget/apply" && method === "POST") {
    const body = (await helpers.readJsonBody(request)) as Record<string, unknown> | null;
    if (body?.["confirm"] !== true || typeof body["token"] !== "string") throw helpers.fail(400, "Forgetting a note needs a preview token and confirm:true.");
    const plan = helpers.previews.take(PREVIEW_KIND, body["token"]) as { projectRoot: string; id: string } | undefined;
    if (!plan) throw helpers.fail(400, "Unknown, expired, or already used preview token. Preview again.");
    await forgetProjectNote(plan.projectRoot, plan.id);
    helpers.sendJson(response, 200, await readProjectNotesView(plan.projectRoot));
    return true;
  }
  return false;
};
