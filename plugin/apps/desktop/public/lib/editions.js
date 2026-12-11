// What a Profile does at each strictness, in plain words, derived from its package steps (never typed by hand), plus
// the ladder that shows a Profile's strictness levels side by side and the ways to start using one. Used by Library and
// the Profile page. Users see one word, Profile; "edition" (a Profile at one strictness) stays inside file formats and ids.

import { get, post } from "./api.js";
import { confirmDialog, html, notMeasured, toString } from "./ui.js";

/**
 * The capability rows of the ladder. `level` is "full", "half" (present but gentle), or "none".
 * The words describe what the user gets, not Notched's internal roles.
 */
export function capabilities(intensity) {
  // Both formats come with their compiled flow (server: flowView.ts); derive the marks from its blocks.
  const nodes = intensity?.flow?.nodes;
  if (Array.isArray(nodes) && nodes.length > 0) return capabilitiesFromFlow(nodes);
  const steps = intensity?.steps ?? [];
  const council = steps.find((step) => step.role === "council");
  const live = steps.find((step) => step.role === "supervisor" && (step.settings?.review ?? "live") === "live");
  const review = steps.find((step) => step.role === "supervisor" && step.settings?.review === "final");
  const gate = steps.find((step) => step.role === "gate");
  const requiredTodos = council && (council.settings?.requirements ?? "required") === "required";
  const stopsOn = [];
  if (gate) stopsOn.push("your checks fail");
  if (gate && requiredTodos) stopsOn.push("a to-do is not accounted for");
  if (review) stopsOn.push(review.settings?.block === "unverified" ? "a claim is not backed by evidence" : "a claim contradicts the evidence");
  return {
    plan: council
      ? { level: requiredTodos ? "full" : "half", text: requiredTodos ? "To-dos it must account for" : "To-dos that guide it" }
      : { level: "none", text: "No plan" },
    watch: live ? { level: "full", text: "Watched while it works" } : { level: "none", text: "Not watched" },
    checks: gate ? { level: "full", text: "Your checks run before it finishes" } : { level: "none", text: "No checks at the end" },
    review: review ? { level: "full", text: "Claims checked against evidence" } : { level: "none", text: "Claims not reviewed" },
    stops: stopsOn.length ? { level: "full", text: `Stops it when ${joinOr(stopsOn)}` } : { level: "none", text: "Never stops it" },
    usesModels: Boolean(council || review),
  };
}

/** The same marks from an edition's flow blocks, so v1 and v2 Profiles compare on equal terms. */
function capabilitiesFromFlow(nodes) {
  const council = nodes.find((node) => node.type === "council");
  const watch = nodes.find((node) => node.type === "supervisor-rules" || node.type === "supervisor-model");
  const checks = nodes.find((node) => node.type === "checks");
  const guard = nodes.find((node) => node.type === "guard");
  const gate = nodes.find((node) => node.type === "gate");
  const judges = nodes.filter((node) => node.type === "evaluator");
  const claimsReview = judges.find((node) => node.builtin === "claims-review");
  const requiredTodos = Boolean(council) && council.requirements !== "guidance";
  const stopsOn = [];
  if (gate && checks) stopsOn.push("your checks fail");
  if (gate && requiredTodos) stopsOn.push("a to-do is not accounted for");
  if (claimsReview && claimsReview.blocks !== "never") stopsOn.push(claimsReview.blocks === "unknown" ? "a claim is not backed by evidence" : "a claim contradicts the evidence");
  if (judges.some((node) => node !== claimsReview && (node.blocks === "fail" || node.blocks === "unknown"))) stopsOn.push("a judge finds a problem");
  if (guard && guard.blocks === "fail") stopsOn.push("a check Notched runs itself fails");
  const checksText = checks && guard ? "Your checks and Notched's own checks run before it finishes" : guard ? "Notched's own checks run before it finishes" : "Your checks run before it finishes";
  return {
    plan: council
      ? { level: requiredTodos ? "full" : "half", text: requiredTodos ? "To-dos it must account for" : "To-dos that guide it" }
      : { level: "none", text: "No plan" },
    watch: watch ? { level: "full", text: "Watched while it works" } : { level: "none", text: "Not watched" },
    checks: checks || guard ? { level: "full", text: checksText } : { level: "none", text: "No checks at the end" },
    review: judges.length
      ? { level: "full", text: claimsReview ? "Claims checked against evidence" : "A model judges the result" }
      : { level: "none", text: "Claims not reviewed" },
    stops: stopsOn.length ? { level: "full", text: `Stops it when ${joinOr(stopsOn)}` } : { level: "none", text: "Never stops it" },
    usesModels: Boolean(council) || judges.length > 0 || nodes.some((node) => node.type === "triage" || node.type === "supervisor-model"),
  };
}

export const CAPABILITY_ROWS = [
  { key: "plan", label: "Plans the task", hint: "Council" },
  { key: "watch", label: "Watches the work", hint: "Supervisor" },
  { key: "checks", label: "Checks the result", hint: "Gate" },
  { key: "review", label: "Reviews its claims", hint: "Supervisor, at the end" },
  { key: "stops", label: "Can stop the agent", hint: "Before it may finish" },
];

/** One sentence: what you get with this edition. */
export function promise(intensity) {
  const caps = capabilities(intensity);
  const parts = [];
  if (caps.plan.level !== "none") parts.push(caps.plan.level === "full" ? "a plan it must follow" : "a plan that guides it");
  if (caps.watch.level !== "none") parts.push("a supervisor watching");
  if (caps.review.level !== "none") parts.push("its claims checked against evidence");
  if (caps.checks.level !== "none") parts.push("your checks before it finishes");
  if (parts.length === 0) return "Your agent works as usual.";
  return `Your agent gets ${joinAnd(parts)}.`;
}

export function shortName(entry, intensity) {
  return `${entry.displayName} · ${intensity.label}`;
}

function joinAnd(items) {
  return items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}
function joinOr(items) {
  return items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} or ${items.at(-1)}`;
}

/** The Profile page, open at one strictness level. */
export function profileHref(entry, intensity) {
  const base = `#/profile/${encodeURIComponent(entry.profileId)}/${encodeURIComponent(entry.version)}`;
  return intensity ? `${base}/${encodeURIComponent(intensity.id)}` : base;
}
/** Older name, kept for screens that link to a Profile at one strictness. */
export const editionHref = profileHref;

/** Where a choice comes from, in a few words. */
export function sourceWords(source) {
  if (source === "machine-default") return "default for every project";
  if (source === "machine-project") return "chosen for this project";
  if (source === "project") return "set by the project's own file";
  return "";
}

/**
 * The ladder: editions side by side, one capability per row. `columns` is a list of
 * { entry, intensity, inUse, isDefault, label? }. `highlightDiffs` marks rows where the editions differ.
 */
export function ladder(columns, { showActions = true, highlightDiffs = true, selectedId } = {}) {
  const cols = Math.min(Math.max(columns.length, 1), 4);
  const caps = columns.map((column) => capabilities(column.intensity));
  const cells = [];
  cells.push(html`<div class="corner"></div>`);
  columns.forEach((column) => {
    cells.push(html`
      <div class="rung-head ${column.inUse ? "in-use" : ""} ${column.intensity.id === selectedId ? "selected" : ""}">
        <h3><a href="${profileHref(column.entry, column.intensity)}">${column.label ?? column.intensity.label}</a></h3>
        <div class="rung-tags">
          ${column.inUse ? html`<span class="tag accent">In use</span>` : ""}
          ${column.isDefault ? html`<span class="tag">Default</span>` : ""}
        </div>
        <p>${promise(column.intensity)}</p>
      </div>`);
  });
  CAPABILITY_ROWS.forEach((row) => {
    // With highlightDiffs, rows where the strictness levels say different things are marked.
    const differs = highlightDiffs && new Set(caps.map((cap) => cap[row.key].text)).size > 1 ? "differs" : "";
    cells.push(html`<div class="cap-label ${differs}">${row.label}<small>${row.hint}</small></div>`);
    caps.forEach((cap, index) => {
      const item = cap[row.key];
      cells.push(html`<div class="cap ${columns[index].inUse ? "in-use" : ""} ${differs}"><span class="mark ${item.level}" aria-hidden="true"></span><span>${item.text}</span></div>`);
    });
  });
  cells.push(html`<div class="cap-label">Time and cost per prompt<small>Measured on your runs</small></div>`);
  columns.forEach((column) => cells.push(html`<div class="cap ${column.inUse ? "in-use" : ""}">${notMeasured()}</div>`));
  if (showActions) {
    cells.push(html`<div class="corner ladder-foot"></div>`);
    columns.forEach((column) => cells.push(html`
      <div class="cap ladder-foot ${column.inUse ? "in-use" : ""}">
        ${column.inUse
          ? html`<span class="pill pass">In use</span>`
          : html`<button type="button" class="btn small primary" data-use-now="${editionKey(column.entry, column.intensity)}" ${column.blocked ? html`disabled title="${column.blocked}"` : ""}>Use</button>`}
      </div>`));
  }
  return html`<div class="ladder cols-${cols}">${cells}</div>`;
}


/**
 * One click: make this Profile, at this strictness, the default for every project on this machine. No dialog: it is
 * the user's own choice, saved on this machine only, and `undo` puts the previous default back. Projects that made
 * their own choice keep it. Resolves { undo } (undefined when there was no previous default to go back to).
 */
export async function useEverywhere({ entry, intensity, previous }) {
  await applyEvery({ profileId: entry.profileId, version: entry.version, intensityId: intensity.id });
  const back = previous?.state === "ok" && previous.selection ? { ...previous.selection } : undefined;
  return { undo: back ? () => applyEvery(back) : undefined };
}

async function applyEvery(selection) {
  const { token } = await post("/api/edition/preview", { scope: "every", selection });
  await post("/api/edition/apply", { token, confirm: true });
}

/** A short notice with an optional Undo, at the bottom of the window. Replaces the previous one. */
export function showToast(message, { undo, onUndone } = {}) {
  document.querySelector(".toast")?.remove();
  const toast = document.createElement("div");
  toast.className = "toast";
  toast.setAttribute("role", "status");
  toast.innerHTML = toString(html`<span>${message}</span>${undo ? html`<button type="button" class="btn small ghost" data-undo>Undo</button>` : ""}`);
  toast.querySelector("[data-undo]")?.addEventListener("click", async () => {
    toast.remove();
    try { await undo(); onUndone?.(); } catch (error) { showToast(`Couldn't undo: ${error.message}`); }
  });
  document.body.append(toast);
  setTimeout(() => toast.remove(), 8000);
}

/** One project only: asks which project, shows exactly what changes, and saves after a confirm. */
export async function useEdition({ entry, intensity, projects }) {
  const projectRoot = await chooseProject({ entry, intensity, projects });
  if (!projectRoot) return false;
  const selection = { profileId: entry.profileId, version: entry.version, intensityId: intensity.id };
  const { token, preview } = await post("/api/edition/preview", { scope: "project", projectRoot, selection });
  const changes = [preview.target];
  for (const need of preview.needs ?? []) changes.push(`Still needed here: ${need}`);
  const ok = await confirmDialog({
    title: `Use ${shortName(entry, intensity)} in this project?`,
    lead: "This is saved on this machine only. Your project's files are not changed.",
    changes,
    confirmLabel: "Use this Profile",
  });
  if (!ok) return false;
  await post("/api/edition/apply", { token, confirm: true });
  return true;
}

function chooseProject({ entry, intensity, projects }) {
  const usable = (projects ?? []).filter((project) => project.exists !== false && project.choice?.source !== "project");
  return new Promise((resolve) => {
    const backdrop = document.createElement("div");
    backdrop.className = "dialog-backdrop";
    backdrop.innerHTML = toString(html`
      <div class="dialog" role="dialog" aria-modal="true" aria-labelledby="scope-title">
        <header><h2 id="scope-title">Use ${shortName(entry, intensity)} in one project</h2></header>
        <div class="dialog-body">
          ${usable.length
            ? html`<div class="field"><label for="scope-project">Project</label><select id="scope-project" class="input">${usable.map((project) => html`<option value="${project.path}">${project.name} · ${project.path}</option>`)}</select></div>
              <p class="muted small">That project keeps this choice when the default for every project changes.</p>`
            : html`<p class="muted">Notched has not run in any project yet. Run your agent in a project once, and it shows up here.</p>`}
        </div>
        <footer>
          <button type="button" class="btn ghost" data-choice="no">Cancel</button>
          <button type="button" class="btn primary" data-choice="yes" ${usable.length ? "" : "disabled"}>Continue</button>
        </footer>
      </div>`);
    const close = (answer) => { backdrop.remove(); document.removeEventListener("keydown", onKey); resolve(answer); };
    const onKey = (event) => { if (event.key === "Escape") close(null); };
    backdrop.addEventListener("click", (event) => {
      const choice = event.target.closest?.("[data-choice]")?.dataset.choice;
      if (choice === "no" || event.target === backdrop) return close(null);
      if (choice === "yes") return close(backdrop.querySelector("#scope-project")?.value ?? null);
    });
    document.addEventListener("keydown", onKey);
    document.body.append(backdrop);
    backdrop.querySelector('[data-choice="no"]').focus();
  });
}

/** Library data, shared by the screens that need it. */
export async function loadLibrary() {
  return get("/api/library");
}

/** Finds [entry, intensity] by ids. */
export function findEdition(library, profileId, version, intensityId) {
  const entry = library.entries.find((item) => item.profileId === profileId && item.version === version);
  const intensity = entry?.intensities.find((item) => item.id === intensityId);
  return entry && intensity ? [entry, intensity] : [];
}

export function isInUse(library, entry, intensity) {
  return library.choice?.state === "ok" && choiceKey(library.choice) === editionKey(entry, intensity);
}

/** `<editionId>@<version>`: versions of one Profile share edition ids, so the screens tell them apart by this. */
export function editionKey(entry, intensity) {
  return `${intensity.editionId}@${entry.version}`;
}

/** A recorded choice's key (older servers sent only the edition id). */
export function choiceKey(choice) {
  return choice?.key ?? choice?.editionId;
}

/**
 * [entry, intensity] for a key, or for a bare edition id (from an older link): then the newest version. Undefined when
 * the library has neither.
 */
export function findByKey(library, key) {
  const items = (library.entries ?? []).flatMap((entry) => entry.intensities.map((intensity) => [entry, intensity]));
  const exact = items.find(([entry, intensity]) => editionKey(entry, intensity) === key);
  if (exact) return exact;
  const parts = (version) => version.split(".").map(Number);
  return items
    .filter(([, intensity]) => intensity.editionId === key)
    .sort(([a], [b]) => parts(b.version)[0] - parts(a.version)[0] || parts(b.version)[1] - parts(a.version)[1])[0];
}

/** How much an edition adds, for ordering editions from light to strict. */
export function editionStrength(intensity) {
  const caps = capabilities(intensity);
  const score = { none: 0, half: 1, full: 2 };
  return ["plan", "watch", "checks", "review", "stops"].reduce((sum, key) => sum + score[caps[key].level], 0);
}

/** A Profile's editions, lightest first. */
export function orderedEditions(entry) {
  return [...entry.intensities].sort((a, b) => editionStrength(a) - editionStrength(b));
}

/**
 * What an edition does, as filterable traits:
 * guides (a plan or a supervisor steer it), stops (it can stop the agent), plan (holds it to a plan),
 * reviews (claims checked against evidence), checks (runs your checks), key (needs a model key).
 */
export function editionTraits(intensity) {
  const caps = capabilities(intensity);
  const traits = new Set();
  if (caps.plan.level !== "none" || caps.watch.level !== "none") traits.add("guides");
  if (caps.stops.level !== "none") traits.add("stops");
  if (caps.plan.level === "full") traits.add("plan");
  if (caps.review.level !== "none") traits.add("reviews");
  if (caps.checks.level !== "none") traits.add("checks");
  if (caps.usesModels) traits.add("key");
  return traits;
}

/** Plain names for a Profile's library fields. */
export function words(id) {
  return String(id ?? "").replaceAll("-", " ").replace(/^./, (first) => first.toUpperCase());
}

export function publisherName(publisherId) {
  if (!publisherId) return "Unknown publisher";
  return publisherId === "notched" ? "Notched" : words(publisherId);
}

export const RUNS_WHERE = {
  local: "On this machine",
  hosted: "Hosted by Notched (later)",
};

/**
 * What Claude Code's installed hook says about an edition: { runs, reason?, notes? }, or undefined when the hook
 * could not be asked (library.claudeCode.message says why).
 */
export function claudeCodeCheck(library, entry, intensity) {
  const view = library?.claudeCode;
  if (!view || view.state !== "ok") return undefined;
  return view.editions.find((item) => item.profileId === entry.profileId && item.version === entry.version && item.editionId === intensity.id);
}
