// Runs: every task your agent ran, finished or not, across every project. One list, and one page per run that tells
// what happened AND is its receipt. (Receipts and Activity used to be two screens.)
// Routes: #/runs (also #/receipts, #/activity) and #/run/<runId>?project=<path> (also #/receipt/<runId>?project=…).

import { get, post } from "../lib/api.js";
import { chickenSvg, cluckAndHop, runWhenPointedAt, shareChicken } from "../lib/chicken.js";
import { showToast } from "../lib/editions.js";
import { ago, empty, errorNote, html, money, pageHead, plural, raw, seconds, toString, verdictPill, when } from "../lib/ui.js";

const PERIODS = [
  { id: "today", label: "Today", api: "7d" },
  { id: "7d", label: "7 days", api: "7d" },
  { id: "30d", label: "30 days", api: "30d" },
  { id: "all", label: "All", api: "all" },
];
const RESULTS = [
  { id: "", label: "Any result" },
  { id: "PASS", label: "Passed" },
  { id: "FAIL", label: "Failed" },
  { id: "UNKNOWN", label: "Not sure" },
  { id: "none", label: "Not checked" },
];

// Remembered for the session, so the list keeps your choices when you come back from a run.
const listState = { period: "7d", project: "", result: "", steppedInOnly: false, limitation: "" };

export async function render(root, ctx) {
  if (ctx.route === "run" || ctx.route === "receipt") return renderRun(root, ctx);
  return renderList(root, ctx);
}

/* ------------------------------------------------------------------ list */

async function renderList(root, ctx) {
  const queryProject = ctx.query.get("project");
  if (queryProject !== null) listState.project = queryProject;
  const period = PERIODS.find((item) => item.id === listState.period) ?? PERIODS[1];
  const params = new URLSearchParams({ period: period.api });
  if (listState.project) params.set("project", listState.project);
  const data = await get(`/api/receipts?${params}`);
  if (!ctx.isCurrent()) return;
  const rows = data.rows ?? [];

  const draw = () => {
    const shown = rows.filter((row) => inPeriod(row, listState.period) && matchesResult(row, listState.result) && (!listState.steppedInOnly || steppedIn(row)) && (!listState.limitation || (row.limitations ?? []).includes(listState.limitation)));
    // The codes this period's receipts carry, most common first, for the "does not cover" filter.
    const codeCounts = new Map();
    for (const row of rows.filter((item) => inPeriod(item, listState.period))) for (const code of row.limitations ?? []) codeCounts.set(code, (codeCounts.get(code) ?? 0) + 1);
    const codes = [...codeCounts].sort((a, b) => b[1] - a[1]);
    const meanings = data.limitationMeanings ?? {};
    const withReceipt = shown.filter((row) => row.verdict && !row.notChecked).length;
    root.innerHTML = toString(html`
      ${pageHead({
        title: "Runs",
        lead: "Every task your agent ran, finished or not. Most are quiet; the ones where Notched stopped or warned your agent stand out. Each run is also its receipt.",
      })}
      <div class="runs-tools">
        <div class="seg" role="group" aria-label="Period">
          ${PERIODS.map((item) => html`<button type="button" data-period="${item.id}" aria-pressed="${item.id === listState.period ? "true" : "false"}">${item.label}</button>`)}
        </div>
        <div class="field runs-select">
          <label for="runs-project">Project</label>
          <select id="runs-project" class="input" data-filter="project">
            <option value="">All projects</option>
            ${(data.projects ?? []).map((item) => html`<option value="${item.path}" ${item.path === listState.project ? html`selected` : ""}>${item.name}</option>`)}
          </select>
        </div>
        <div class="field runs-select">
          <label for="runs-result">Result</label>
          <select id="runs-result" class="input" data-filter="result">
            ${RESULTS.map((item) => html`<option value="${item.id}" ${item.id === listState.result ? html`selected` : ""}>${item.label}</option>`)}
          </select>
        </div>
        ${codes.length || listState.limitation ? html`
        <div class="field runs-select">
          <label for="runs-limitation">The receipt does not cover</label>
          <select id="runs-limitation" class="input" data-filter="limitation">
            <option value="">Anything (no filter)</option>
            ${listState.limitation && !codeCounts.has(listState.limitation) ? html`<option value="${listState.limitation}" selected>${limitationLabel(listState.limitation, meanings)} (0)</option>` : ""}
            ${codes.map(([code, n]) => html`<option value="${code}" ${code === listState.limitation ? html`selected` : ""}>${limitationLabel(code, meanings)} (${n})</option>`)}
          </select>
        </div>` : ""}
        <label class="runs-check"><input type="checkbox" data-stepped ${listState.steppedInOnly ? "checked" : ""}> Only where Notched stepped in</label>
        <div class="runs-count muted small">${plural(shown.length, "task")} · ${withReceipt} with a checked receipt</div>
      </div>
      ${shown.length === 0
        ? html`<div class="card">${empty(listState.steppedInOnly ? "Notched didn't step in" : "No tasks here", listState.steppedInOnly ? "In this period Notched didn't stop or warn your agent." : "Tasks appear here once your agent runs with Notched in a project.")}</div>`
        : groupByDay(shown).map(([day, items]) => html`
          <section class="section">
            <div class="section-head"><h2 class="section-title">${day}</h2><span class="muted small">${plural(items.length, "task")}</span></div>
            <div class="card list runs-list">${collapseQuiet(items).map(rowFor)}</div>
          </section>`)}
      ${data.truncated ? html`<p class="muted small section">Showing the newest ${rows.length}. Narrow the period or pick a project to see older ones.</p>` : ""}`);
  };
  draw();

  runWhenPointedAt(root);
  root.addEventListener("click", async (event) => {
    const chicken = event.target.closest("[data-chicken]");
    if (chicken?.dataset.chicken === "cluck") return void cluckAndHop(chicken);
    if (chicken) {
      const row = rows.find((item) => item.runId === chicken.dataset.run);
      if (!row?.chicken) return;
      try {
        if (chicken.dataset.chicken === "share") await shareChicken(row.chicken);
        else {
          chicken.disabled = true;
          await askedForThis(row, draw);
        }
      } catch (error) {
        chicken.disabled = false;
        showToast(`That didn't work: ${error.message}`);
      }
      return;
    }
    const button = event.target.closest("[data-period]");
    if (!button) return;
    const before = PERIODS.find((item) => item.id === listState.period)?.api;
    listState.period = button.dataset.period;
    const after = PERIODS.find((item) => item.id === listState.period)?.api;
    if (before === after) draw();
    else ctx.rerender();
  });
  root.addEventListener("change", (event) => {
    const target = event.target;
    if (target.matches("[data-stepped]")) {
      listState.steppedInOnly = target.checked;
      draw();
    } else if (target.matches('[data-filter="limitation"]')) {
      listState.limitation = target.value;
      draw();
    } else if (target.matches('[data-filter="result"]')) {
      listState.result = target.value;
      draw();
    } else if (target.matches('[data-filter="project"]')) {
      listState.project = target.value;
      ctx.rerender();
    }
  });
  root.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const links = [...root.querySelectorAll("a.row, .runs-caught-link")];
    if (links.length === 0) return;
    const index = links.indexOf(document.activeElement);
    const next = event.key === "ArrowDown" ? Math.min(links.length - 1, index + 1) : Math.max(0, index - 1);
    links[next].focus();
    event.preventDefault();
  });
}

/** A limitation code's meaning, short enough for a menu. */
function limitationLabel(code, meanings) {
  const meaning = meanings[code];
  if (!meaning) return code;
  const first = meaning.split(/[;:.]/)[0].trim();
  return first.length > 70 ? `${first.slice(0, 67)}…` : first;
}

function runHref(row) {
  return `#/run/${encodeURIComponent(row.runId)}?${new URLSearchParams({ project: row.project })}`;
}

function rowFor(item) {
  if (item.quiet) {
    return html`
      <div class="row runs-quiet">
        <div><div class="row-title">${plural(item.runs.length, "quiet task")}, nothing to check</div><div class="row-sub">${[projectsOf(item.runs), timeSpan(item.runs)].filter(Boolean).join(" · ")}</div></div>
        <div class="row-end"><span class="pill neutral">Not checked</span></div>
      </div>`;
  }
  const row = item.row;
  const tone = rowTone(row);
  if (row.chicken) return caughtRow(row, tone);
  return html`
    <a class="row runs-row ${tone ? `tone-${tone}` : ""}" href="${runHref(row)}">
      <div>
        <div class="row-title">${summary(row)}</div>
        <div class="row-sub">${[row.projectName, editionShort(row.edition), todoWords(row), ago(row.startedAt)].filter(Boolean).join(" · ")}</div>
        ${needsReason(row) && row.why ? html`<div class="row-sub">${row.why}</div>` : ""}
        ${row.setupProblem ? html`<div class="row-sub runs-warn">Couldn't follow the Profile: ${row.setupProblem}</div>` : ""}
      </div>
      <div class="row-end">${statusPill(row)}</div>
    </a>`;
}

/** A run where Notched itself saw the agent remove or weaken a test or a check. */
function caughtRow(row, tone) {
  const { head, line } = row.chicken;
  return html`
    <div class="row runs-row runs-caught ${tone ? `tone-${tone}` : ""}">
      <button type="button" class="chicken" data-chicken="cluck" aria-label="${head ? "Your agent, a chicken with its head back on" : "Your agent, a chicken without a head"}. Press to hear it cluck.">${raw(chickenSvg(head))}</button>
      <a class="runs-caught-link" href="${runHref(row)}">
        <div class="row-title">${head ? "Head back on" : line}</div>
        <div class="row-sub">${head ? line : summary(row)}</div>
        <div class="row-sub">${[row.projectName, editionShort(row.edition), todoWords(row), ago(row.startedAt)].filter(Boolean).join(" · ")}</div>
      </a>
      <div class="row-end">
        <button type="button" class="btn small ghost" data-chicken="asked" data-run="${row.runId}">I asked for this</button>
        <button type="button" class="btn small ghost" data-chicken="share" data-run="${row.runId}">Share this chicken</button>
        ${statusPill(row)}
      </div>
    </div>`;
}

/** "I asked for this" is one more local mark on the run, like Right and Wrong; the verdict and receipt stay as they are. */
async function askedForThis(row, redraw) {
  const { chicken } = row;
  const mark = (verdict) => post(`/api/feedback?${new URLSearchParams({ project: row.project })}`, { runId: row.runId, kind: "asked-for", verdict, attempt: chicken.attempt });
  await mark("right");
  delete row.chicken;
  redraw();
  showToast("Chicken gone. The result stays the same.", { undo: () => mark("wrong"), onUndone: () => { row.chicken = chicken; redraw(); } });
}

/** One plain line: what happened, from Notched's point of view. */
function summary(row) {
  if (row.running) return "Still working";
  if (row.abandoned) return "Never finished";
  if (row.endReason === "gate-failed" && row.gateRepeats >= 2) return "Stopped after the same failure repeated; not a pass";
  const verdict = row.notChecked ? null : row.verdict ?? (row.gateVerdict === "SKIPPED" ? null : row.gateVerdict);
  if (verdict === "PASS") return "Checks passed";
  if (verdict === "FAIL") return row.blocks ? `Notched stopped it ${plural(row.blocks, "time")}: a check failed` : "A check failed";
  if (verdict === "UNKNOWN") return row.blocks ? `Notched stopped it ${plural(row.blocks, "time")}: not sure it was done` : "Not sure it was done";
  if (row.planned > 0) return "Finished without checks";
  return "Nothing to check";
}

function statusPill(row) {
  if (row.running) return html`<span class="pill neutral">Running</span>`;
  if (row.notChecked || !row.verdict) return html`<span class="pill neutral" title="${row.why ?? ""}">Not checked</span>`;
  return verdictPill(row.verdict);
}

/** A run without a checked receipt shows its reason on a second line. */
function needsReason(row) {
  return !row.running && (row.notChecked || !row.verdict);
}

function rowTone(row) {
  if (row.verdict === "FAIL" || row.endReason === "gate-failed") return "fail";
  if (row.verdict === "UNKNOWN" || row.setupProblem || row.blocks) return "unknown";
  return "";
}

function steppedIn(row) {
  return Boolean(row.blocks) || row.endReason === "gate-failed" || Boolean(row.setupProblem);
}

function matchesResult(row, result) {
  if (!result) return true;
  if (result === "none") return !row.running && (row.notChecked || !row.verdict);
  return !row.notChecked && row.verdict === result;
}

function isQuiet(row) {
  return !row.chicken && !row.running && !row.blocks && row.planned === 0 && (row.notChecked || !row.verdict) && !row.setupProblem && row.endReason !== "gate-failed";
}

function collapseQuiet(rows) {
  const out = [];
  for (const row of rows) {
    const last = out.at(-1);
    if (isQuiet(row) && last?.quiet) last.runs.push(row);
    else if (isQuiet(row)) out.push({ quiet: true, runs: [row] });
    else out.push({ row });
  }
  // A single quiet run reads better as a normal row.
  return out.map((item) => (item.quiet && item.runs.length === 1 ? { row: item.runs[0] } : item));
}

function projectsOf(rows) {
  const names = [...new Set(rows.map((row) => row.projectName))];
  return names.length > 2 ? plural(names.length, "project") : names.join(", ");
}

function timeSpan(rows) {
  const first = when(rows.at(-1).startedAt);
  const last = when(rows[0].startedAt);
  return first === last ? first : `${first} – ${last}`;
}

function groupByDay(rows) {
  const groups = new Map();
  for (const row of rows) {
    const key = dayLabel(row.startedAt);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return [...groups.entries()];
}

function dayLabel(iso) {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "Unknown date";
  const startOf = (value) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const diff = Math.round((startOf(new Date()) - startOf(date)) / 86_400_000);
  if (diff === 0) return "Today";
  if (diff === 1) return "Yesterday";
  return date.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" });
}

function inPeriod(row, period) {
  if (period !== "today") return true;
  const started = Date.parse(row.startedAt);
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  return Number.isFinite(started) && started >= start.getTime();
}

/** "Bugfix: Proof First · General · Standard" reads better as "Bugfix: Proof First · Standard" in a list. */
function editionShort(name) {
  if (!name) return "No Profile";
  const parts = String(name).split(" · ");
  return parts.length === 3 && parts[1] === "General" ? `${parts[0]} · ${parts[2]}` : name;
}

function todoWords(row) {
  if (!row.planned) return "";
  return row.advisory ? plural(row.planned, "guiding to-do") : plural(row.planned, "to-do");
}

/** Task length: seconds below a minute, then minutes, then hours. */
function duration(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return undefined;
  if (ms < 60_000) return seconds(ms);
  const minutes = Math.round(ms / 60_000);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/* ------------------------------------------------------------------ one run: what happened + its receipt */

async function renderRun(root, ctx) {
  const runId = ctx.params[0] ?? "";
  const library = await get("/api/library").catch(() => null);
  if (!ctx.isCurrent()) return;
  const serverProject = library?.projectRoot ?? "";
  const project = ctx.query.get("project") || serverProject;
  const back = { href: "#/runs", label: "Runs" };
  const params = new URLSearchParams({ project, runId });

  let receiptData;
  try {
    receiptData = await get(`/api/receipts/one?${params}`);
  } catch (error) {
    if (!ctx.isCurrent()) return;
    root.innerHTML = toString(html`${pageHead({ title: "Run", back })}${errorNote(error)}`);
    return;
  }
  if (!ctx.isCurrent()) return;

  // The step-by-step story comes from the run's project's live records (any project Notched has run in).
  const own = Boolean(project);
  const inProject = samePath(project, serverProject) ? "" : `&project=${encodeURIComponent(project)}`;
  let detail = null;
  let events = [];
  let storyError = null;
  if (own) {
    try {
      const [runDetail, live] = await Promise.all([
        get(`/api/live-runs/run?runId=${encodeURIComponent(runId)}${inProject}`),
        get(`/api/live-runs${inProject ? `?${inProject.slice(1)}` : ""}`).catch(() => null),
      ]);
      detail = runDetail;
      events = collectEvents(live, runId);
    } catch (error) {
      storyError = error;
    }
    if (!ctx.isCurrent()) return;
  }

  const receipt = receiptData.receipt;
  const state = { answers: detail?.feedback?.answers ?? [], draftKey: null, busy: false, error: null, verify: null };
  const draw = () => {
    root.innerHTML = toString(html`
      ${pageHead({
        title: headline(receiptData, detail),
        lead: html`${receiptData.projectName}${receiptData.edition ? html` · ${editionShort(receiptData.edition.name)}` : ""} · started ${when(receiptData.startedAt)}${detail?.durationMs && !detail.abandoned ? html` · ${duration(detail.durationMs)}` : ""}`,
        back,
        actions: html`
          ${receiptData.running ? html`<span class="pill neutral">Running</span>` : receipt && !receipt.notChecked ? verdictPill(receipt.verdict) : html`<span class="pill neutral">Not checked</span>`}
          ${receipt ? html`<button type="button" class="btn small" data-verify>Verify</button><a class="btn small" href="/api/receipts/raw?${params}" download>Export</a>` : ""}`,
      })}
      ${state.verify ? state.verify : ""}
      ${state.error ? html`<div class="note bad"><span><strong>Couldn't save your answer.</strong> ${state.error}</span></div>` : ""}
      ${verdictCard(receiptData, receipt)}

      <section class="section">
        <div class="section-head"><h2 class="section-title">What happened</h2></div>
        ${own
          ? detail
            ? story({ detail, events, state })
            : html`<div class="card card-pad"><p class="muted">The step-by-step record of this task couldn't be read${storyError ? `: ${storyError instanceof Error ? storyError.message : String(storyError)}` : "."}</p></div>`
          : html`<div class="card card-pad"><p class="muted">This task's project isn't known to Notched, so only its receipt is shown.</p></div>`}
      </section>

      <section class="section">
        <div class="section-head"><h2 class="section-title">The receipt</h2>${receipt ? html`<span class="muted small">${receipt.signed ? "Signed" : "Unsigned"}</span>` : ""}</div>
        ${receipt ? receiptBody(receiptData, receipt) : html`<div class="card card-pad"><p>${receiptData.why ?? "There is no receipt for this run."}</p></div>`}
      </section>`);
  };
  draw();

  root.addEventListener("click", async (event) => {
    if (event.target.closest("[data-verify]") && receipt) {
      const v = receipt.verification;
      state.verify = html`<div class="note ${v.intact ? "good" : "bad"} runs-verify"><span><strong>${v.intact ? "Receipt intact." : "Receipt not intact."}</strong> ${v.explanation} ${v.signature}</span></div>`;
      draw();
      return;
    }
    const button = event.target.closest("[data-feedback]");
    if (!button || state.busy || !detail) return;
    const item = itemFrom(button);
    const action = button.dataset.feedback;
    if (action === "wrong") {
      state.draftKey = keyOf(item);
      draw();
      root.querySelector("[data-note]")?.focus();
      return;
    }
    if (action === "cancel") {
      state.draftKey = null;
      draw();
      return;
    }
    const verdict = action === "right" ? "right" : "wrong";
    const note = action === "save" ? root.querySelector("[data-note]")?.value ?? "" : "";
    state.busy = true;
    state.error = null;
    draw();
    try {
      const payload = await post(`/api/feedback${inProject ? `?${inProject.slice(1)}` : ""}`, {
        runId: detail.runId,
        kind: item.kind,
        verdict,
        ...(note.trim() ? { note: note.trim() } : {}),
        ...(item.attempt !== null ? { attempt: item.attempt } : {}),
        ...(item.eventReceivedAt ? { eventReceivedAt: item.eventReceivedAt } : {}),
        ...(item.rule ? { rule: item.rule } : {}),
        ...(item.requirementId ? { requirementId: item.requirementId } : {}),
      });
      state.answers = payload.answers ?? state.answers;
      state.draftKey = null;
    } catch (error) {
      state.error = error instanceof Error ? error.message : String(error);
    } finally {
      state.busy = false;
      if (ctx.isCurrent()) draw();
    }
  });
}

function headline(data, detail) {
  if (data.running) return "Still working";
  if (data.abandoned || detail?.abandoned) return "Never finished";
  const receipt = data.receipt;
  if (!receipt || receipt.notChecked) return "Not checked";
  if (receipt.verdict === "PASS") return "Checks passed";
  if (receipt.verdict === "FAIL") return "A check failed";
  if (receipt.verdict === "UNKNOWN") return "Not sure it was done";
  return "Run";
}

/** Verdict first, then why. */
function verdictCard(data, receipt) {
  if (!receipt) {
    return html`
      <section class="card card-pad runs-verdict">
        <div>
          <h2>${data.running ? "Not checked yet" : "No receipt"}</h2>
          <p class="runs-why">${data.why ?? "Notched did not check this run."}</p>
          ${data.setupProblem ? html`<div class="note warn"><span><strong>Couldn't follow the Profile.</strong> ${data.setupProblem}</span></div>` : ""}
        </div>
      </section>`;
  }
  return html`
    <section class="card card-pad runs-verdict">
      <div>${receipt.notChecked ? html`<span class="pill neutral">Not checked</span>` : verdictPill(receipt.verdict)}</div>
      <div>
        <h2>${receipt.notChecked ? "Notched did not check this task" : "What Notched decided"}</h2>
        <p class="runs-why">${receipt.notChecked ? data.why : receipt.gateSummary}</p>
        ${(data.gateReasons ?? []).length && !receipt.notChecked ? html`<ul class="runs-reasons">${data.gateReasons.map((reason) => html`<li>${reason}</li>`)}</ul>` : ""}
        ${data.blocks > 0 ? html`<p class="muted small">The agent was stopped ${plural(data.blocks, "time")} before this.</p>` : ""}
        ${receipt.verdict === "PASS" ? html`<p class="muted small">Passed means your checks passed when Notched ran them, not that the task is done.</p>` : ""}
      </div>
    </section>`;
}

/* ------------------------------------------------------------------ the story (this project's runs) */

function samePath(a, b) {
  const norm = (value) => String(value ?? "").replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
  return norm(a) === norm(b);
}

function collectEvents(snapshot, runId) {
  if (!snapshot || !snapshot.available) return [];
  const found = [];
  for (const session of snapshot.sessions ?? []) for (const run of session.runs ?? []) if (run.runId === runId) found.push(...(run.events ?? []));
  for (const entry of snapshot.outsideEvents ?? []) if (entry.runId === runId) found.push(entry.event);
  return found.sort((left, right) => Date.parse(left.receivedAt) - Date.parse(right.receivedAt));
}

function story({ detail, events, state }) {
  const council = detail.council ?? { state: "missing" };
  const record = council.state === "ok" ? council.record : null;
  const advisory = detail.setup?.requirements === "advisory";
  const requirements = record?.requirements ?? detail.requirements ?? [];
  const toolEvents = events.filter((event) => event.tool);
  // A denied Stop is the gate holding the agent; the attempts show those.
  const denied = events.filter((event) => event.decision === "denied" && event.event !== "Stop");
  // A nudge decided before an action is recorded twice: held on the PreToolUse, delivered on that call's PostToolUse.
  // Show it once; a held one with no delivery means the action did not finish, so Claude never got it.
  // Same call: Claude Code's tool_use_id when both sides have one, otherwise the tool and input hash, later in the run.
  const sameCall = (held, post) => (held.toolUseId && post.toolUseId ? held.toolUseId === post.toolUseId : held.tool === post.tool && held.inputSha256 === post.inputSha256 && events.indexOf(post) > events.indexOf(held));
  const delivered = (held) => events.some((event) => (event.event === "PostToolUse" || event.event === "PostToolUseFailure") && event.supervisor && sameCall(held, event));
  // Not delivered only once the call is over: something came after it, or the task ended. Before that it may still run.
  const finished = (held) => detail.status === "ended" || events.indexOf(held) < events.length - 1;
  const interventions = events.filter((event) => event.supervisor && !(event.supervisor.held && (delivered(event) || !finished(event))));
  const checks = detail.receipt?.checks ?? [];
  // Checks Notched ran or observed itself, apart from a Profile evaluator's verdict, which is one model's judgment.
  const ran = checks.filter((check) => !check.judgment);
  const judged = checks.filter((check) => check.judgment);
  const blockedAttempts = (detail.attempts ?? []).filter((attempt) => attempt.blocked);
  const waivers = (detail.reportRows ?? []).filter((row) => row.status === "OUT_OF_SCOPE");
  const stuck = detail.endReason === "gate-failed" && (detail.gate?.repeats ?? 0) >= 2;
  const verdict = detail.gate?.lastVerdict ?? null;

  return html`
    ${detail.setupProblem ? html`<div class="note warn runs-gap"><span><strong>Couldn't follow the Profile.</strong> ${detail.setupProblem} This task ran your checks only.</span></div>` : ""}
    <ol class="story">
      ${step(1, "You asked", "checked", html`
        <p>${Number(detail.prompt?.length ?? 0).toLocaleString()} characters. Notched keeps only the length and a fingerprint, never the text.</p>`)}

      ${step(2, "The plan", "judgment", planStep({ council, record, requirements, advisory }))}

      ${step(3, "What the agent did", "agent", html`
        ${events.length === 0
          ? html`<p class="muted">No tool calls were recorded for this task.</p>`
          : html`<p>${plural(toolEvents.length, "tool call")}${denied.length ? `, ${denied.length} blocked by Notched before they ran` : ""}.</p>`}
        ${interventions.length ? html`
          <div class="story-items">
            ${interventions.map((event) => html`
              <div class="story-item tone-${event.supervisor.action === "block" ? "fail" : "unknown"}">
                <div><strong>${event.supervisor.action === "block" ? "Supervisor stopped an action" : event.supervisor.held ? "Supervisor's warning was not delivered (the action did not finish)" : "Supervisor warned the agent"}</strong> <span class="muted small">· ${ruleWords(event.supervisor.rule)}</span></div>
                ${event.reason ? html`<p class="small">${event.reason}</p>` : ""}
                ${feedback({ kind: event.supervisor.action === "block" ? "live-block" : "live-nudge", attempt: null, eventReceivedAt: event.receivedAt, rule: event.supervisor.rule, requirementId: null }, state)}
              </div>`)}
          </div>` : ""}
        ${denied.filter((event) => !event.supervisor).length ? html`
          <ul class="story-list">${denied.filter((event) => !event.supervisor).slice(0, 5).map((event) => html`<li><span class="pill fail">Blocked</span> ${event.tool ?? "tool"} <span class="mono">${event.path ?? ""}</span> ${event.reason ? html`<span class="muted small">— ${event.reason}</span>` : ""}</li>`)}</ul>` : ""}`)}

      ${step(4, "Supervisor's final review", "judgment", reviewStep(detail, state))}

      ${step(5, "Notched checked", "checked", html`
        ${!detail.gate
          ? html`<p class="muted">Notched didn't check this task${detail.status === "active" ? " yet" : ""}.</p>`
          : html`
            ${ran.length
              ? html`<p>${ran.filter((check) => check.status === "PASS").length} of ${plural(ran.length, "check")} passed when Notched ran them.</p>`
              : html`<p class="muted">${judged.length ? "Notched ran no checks of its own for this task; the result rests on the model judgments below." : "Notched recorded a result but no individual checks."}</p>`}
            ${judged.length ? html`
              <div class="story-items">
                ${judged.map((check) => html`
                  <div class="story-item tone-${check.status === "PASS" ? "pass" : check.status === "FAIL" ? "fail" : "unknown"}">
                    <div><strong>A model judged ${check.id.replace(/^profile-/, "")}</strong> <span class="claim judgment">model judgment, not proof</span></div>
                    <p class="small">${check.summary}</p>
                  </div>`)}
              </div>` : ""}
            ${blockedAttempts.length ? html`
              <div class="story-items">
                ${blockedAttempts.map((attempt) => html`
                  <div class="story-item tone-${attempt.verdict === "FAIL" ? "fail" : "unknown"}">
                    <div><strong>Notched stopped the agent from finishing</strong> <span class="muted small">· attempt ${attempt.attempt} · ${attempt.verdict === "FAIL" ? "a check failed" : "not sure it was done"}</span></div>
                    ${feedback({ kind: "gate-block", attempt: attempt.attempt, eventReceivedAt: null, rule: null, requirementId: null }, state)}
                  </div>`)}
              </div>` : ""}`}`)}

      ${step(6, "Result", "checked", html`
        <p>${detail.status === "active" && !detail.abandoned ? "Still running." : detail.abandoned ? "Never finished, so nothing was checked." : resultWords(verdict, waivers.length)}</p>
        ${stuck ? html`<div class="note warn"><span><strong>Stopped after the same failure repeated.</strong> Notched let the agent stop instead of blocking again. This is not a pass.</span></div>` : ""}
        ${waivers.length ? html`<p class="small muted">${plural(waivers.length, "to-do")} waived by the agent. Waivers are the agent's word, never counted as passed.</p>` : ""}`)}
    </ol>`;
}

function step(number, title, claim, body) {
  return html`
    <li class="story-step card card-pad">
      <div class="story-head"><span class="story-num">${number}</span><h2>${title}</h2><span class="claim ${claim}"></span></div>
      <div class="story-body">${body}</div>
    </li>`;
}

function planStep({ council, record, requirements, advisory }) {
  if (council.state === "invalid") return html`<p class="muted">The plan's record couldn't be read, so nothing from it is shown.</p>`;
  if (!record) return html`<p class="muted">Council didn't plan this task.</p>`;
  if (record.status === "NOT_NEEDED") return html`<p class="muted">Council judged this wasn't a change to the project, so it planned nothing.</p>`;
  if (record.status !== "OK") return html`<p class="muted">Council couldn't plan this task${record.reasons?.[0] ? `: ${record.reasons[0]}` : "."}</p>`;
  const cost = money(record.totals?.costUsd);
  return html`
    <p>${requirements.length === 0 ? "Council planned no to-dos." : `Council planned ${plural(requirements.length, "to-do")}${advisory ? " to guide the agent (they don't affect the result)" : " the agent must account for"}.`}
      <span class="muted small">${[seconds(record.totals?.durationMs), cost].filter(Boolean).join(" · ")}</span></p>
    ${requirements.length ? html`<ul class="story-list">${requirements.map((item) => html`<li>${item.description}${item.checkMethod ? html` <span class="muted small">· check: ${item.checkMethod}</span>` : ""}</li>`)}</ul>` : ""}`;
}

function reviewStep(detail, state) {
  const setupReview = detail.setup?.finalReview ?? null;
  const attempts = detail.finalReview?.attempts ?? [];
  const latest = attempts.at(-1) ?? null;
  if (!setupReview) return html`<p class="muted">This Profile doesn't review the agent's claims at the end.</p>`;
  if (!latest) return html`<div class="note warn"><span><strong>The review didn't run.</strong> This Profile needs it, so finishing wasn't accepted without it. Never a pass.</span></div>`;
  if (latest.status !== "OK") {
    return html`<div class="note warn"><span><strong>The review didn't run:</strong> ${(latest.reasons ?? []).join(" ") || "no reason was recorded"}. Never a pass.</span></div>`;
  }
  const words = { SUPPORTED: "backed by the evidence", CONTRADICTED: "contradicted by the evidence", UNVERIFIED: "couldn't be confirmed from the evidence", NOT_REVIEWED: "not reviewed" };
  return html`
    <p class="small muted">A model's judgment of the agent's claims against what actually happened. It can catch a false claim; a supported claim isn't proof.</p>
    <div class="story-items">
      ${(latest.findings ?? []).map((finding) => {
        const blocked = finding.status === "CONTRADICTED" || (latest.blockOn === "unverified" && finding.status === "UNVERIFIED");
        return html`
          <div class="story-item ${blocked ? "tone-fail" : ""}">
            <div><strong>${finding.claimStatus === null ? "No claim" : `Agent says ${finding.claimStatus === "PASS" ? "done" : finding.claimStatus.toLowerCase()}`}</strong> · ${words[finding.status] ?? finding.status}${blocked ? html` · <strong>stopped it from finishing</strong>` : ""}</div>
            <p class="small">${finding.reason}</p>
            ${blocked ? feedback({ kind: "final-review", attempt: latest.attempt, eventReceivedAt: null, rule: null, requirementId: finding.requirementId }, state) : ""}
          </div>`;
      })}
    </div>
    <p class="small muted">${[`Attempt ${latest.attempt}`, money(latest.totals?.costUsd)].filter(Boolean).join(" · ")}</p>`;
}

function ruleWords(rule) {
  const words = {
    "notched-state": "it touched Notched's own records or settings",
    "check-changed": "it changed what Notched checks",
    "skip-verification": "it tried to skip verification",
    "repeat-without-change": "it repeated a command without changing anything",
    "test-disabled": "it switched off a test",
    "edit-churn": "it kept editing the same file",
  };
  return words[rule] ?? rule;
}

function resultWords(verdict, waivers) {
  if (verdict === "PASS") return waivers ? "Your checks passed; some to-dos were waived by the agent." : "Your checks passed when Notched ran them.";
  if (verdict === "FAIL") return "A check failed.";
  if (verdict === "UNKNOWN") return "Not sure the task was done. Not sure is never a pass.";
  return "Notched didn't check this task.";
}

/* ------------------------------------------------------------------ the receipt */

function receiptBody(data, receipt) {
  return html`
    ${todos(receipt)}
    ${checks(receipt)}
    ${editionSteps(receipt)}
    ${review(receipt)}
    ${modelCalls(data.modelCalls)}
    ${receipt.limitations.length ? html`
      <div class="runs-sub">
        <h3 class="runs-subtitle">What this receipt does not cover</h3>
        <div class="card card-pad"><ul class="runs-limits">${receipt.limitations.map((item) => html`<li>${item.text} <span class="runs-code mono" title="Limitation code: the same in every receipt, for filtering">${item.code}</span></li>`)}</ul></div>
      </div>` : ""}
    <details class="fold runs-sub">
      <summary>Details</summary>
      <dl class="kv runs-kv">
        <dt>Task</dt><dd class="mono">${data.runId}</dd>
        ${receipt.profile ? html`<dt>Edition</dt><dd>${data.edition?.name ?? `${receipt.profile.id} ${receipt.profile.version} ${receipt.profile.intensityId}`}</dd>
        <dt>Profile fingerprint</dt><dd class="mono">${receipt.profile.packageHash}</dd>` : ""}
        <dt>Receipt file</dt><dd class="mono">${receipt.path}</dd>
        <dt>Receipt digest</dt><dd class="mono">${receipt.digest}</dd>
        <dt>Format</dt><dd>${receipt.schemaVersion}</dd>
        <dt>Signed</dt><dd>${receipt.signed ? "Yes" : "Unsigned"}</dd>
        ${(data.continuedAt ?? []).length ? html`<dt>Continued</dt><dd>After a background task finished: ${data.continuedAt.map((at) => when(at)).join(", ")}</dd>` : ""}
        ${(data.messages ?? []).length ? html`<dt>Added while working</dt><dd>${data.messages.map((item) => `${when(item.at)} (${item.added === 1 ? "1 to-do" : `${item.added} to-dos`})`).join(", ")}</dd>` : ""}
      </dl>
    </details>`;
}

function todos(receipt) {
  if (receipt.requirements.length === 0) return "";
  return html`
    <div class="runs-sub">
      <div class="section-head"><h3 class="runs-subtitle">To-dos</h3><span class="claim agent">what it reported, not verified</span></div>
      <div class="card list">
        ${receipt.requirements.map((item) => html`
          <div class="row">
            <div><div class="row-title">${item.description ?? item.id}</div><div class="row-sub">${item.summary}</div></div>
            <div class="row-end">${item.status === "OUT_OF_SCOPE" ? html`<span class="tag">Waived by the agent</span>` : verdictPill(item.status)}</div>
          </div>`)}
      </div>
    </div>`;
}

function checks(receipt) {
  return html`
    <div class="runs-sub">
      <div class="section-head"><h3 class="runs-subtitle">Checks</h3><span class="claim checked">ran them itself</span></div>
      <div class="card list">
        ${receipt.checks.length === 0
          ? empty("No checks ran", "This project had no checks for Notched to run.")
          : receipt.checks.map((item) => html`
            <div class="row">
              <div>
                <div class="row-title">${item.id}${item.command ? html` <span class="mono muted">${item.command}</span>` : ""}${item.judgment ? html` <span class="claim judgment">model judgment, not proof</span>` : ""}</div>
                <div class="row-sub">${item.summary}${item.evidence ? html` · output in <span class="mono">${item.evidence}</span>` : ""}</div>
              </div>
              <div class="row-end">
                ${item.durationMs !== null ? html`<span class="muted small">${seconds(item.durationMs)}</span>` : ""}
                ${verdictPill(item.status)}
              </div>
            </div>`)}
      </div>
    </div>`;
}

/** A v2 edition's own stop steps that Notched ran itself: required checks and guards. Model verdicts go under the review. */
function editionSteps(receipt) {
  const steps = receipt.evaluators.filter((item) => !item.modelJudgment && !item.id.startsWith("supervisor-"));
  if (steps.length === 0) return "";
  return html`
    <div class="runs-sub">
      <div class="section-head"><h3 class="runs-subtitle">The Profile's own steps</h3><span class="claim checked">ran them itself</span></div>
      <div class="card list">
        ${steps.map((item) => html`
          <div class="row">
            <div><div class="row-title">${item.id}${item.required ? "" : html` <span class="muted small">does not block</span>`}</div><div class="row-sub">${item.summary}</div></div>
            <div class="row-end">${verdictPill(item.status)}</div>
          </div>`)}
      </div>
    </div>`;
}

const FINDING = {
  SUPPORTED: { word: "Backed by evidence", tone: "pass" },
  CONTRADICTED: { word: "Contradicted", tone: "fail" },
  UNVERIFIED: { word: "Could not confirm", tone: "unknown" },
  NOT_REVIEWED: { word: "Not reviewed", tone: "neutral" },
};

function review(receipt) {
  const evaluators = receipt.evaluators.filter((item) => item.modelJudgment);
  if (!receipt.review && evaluators.length === 0) return "";
  const findings = receipt.review?.findings ?? [];
  return html`
    <div class="runs-sub">
      <div class="section-head"><h3 class="runs-subtitle">${receipt.review ? "Supervisor's review" : "Model review"}</h3><span class="claim judgment">one model's reading of the evidence, not proof</span></div>
      <div class="card list">
        ${receipt.review && receipt.review.status !== "OK"
          ? html`<div class="row"><div><div class="row-title">The review did not run</div><div class="row-sub">${receipt.review.reasons.join(" ") || "No reason was recorded."}</div></div><div class="row-end">${verdictPill("UNKNOWN")}</div></div>`
          : ""}
        ${findings.map((item) => {
          const word = FINDING[item.status] ?? { word: item.status, tone: "neutral" };
          return html`
            <div class="row">
              <div><div class="row-title">${item.requirementId}</div><div class="row-sub">${item.claimStatus ? `The agent said ${item.claimStatus === "PASS" ? "done" : item.claimStatus.toLowerCase()}. ` : ""}${item.reason}</div></div>
              <div class="row-end"><span class="pill ${word.tone}">${word.word}</span></div>
            </div>`;
        })}
        ${evaluators.map((item) => html`
          <div class="row"><div><div class="row-sub">${item.summary}</div></div><div class="row-end">${verdictPill(item.status)}</div></div>`)}
      </div>
    </div>`;
}

const STEP_NAMES = {
  triage: "Council's triage",
  council: "Council's plan",
  grounding: "Grounding check",
  "supervisor-look": "Supervisor looked at a flagged action",
  "claims-review": "Supervisor's review",
  agent: "The agent's model (as reported)",
};

function stepName(step) {
  if (step.kind === "evaluator") return `Evaluator ${step.id.replace(/^profile-/, "")}`;
  return STEP_NAMES[step.kind] ?? step.id;
}

function tokens(n) {
  return n >= 10000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

/** What one step's calls cost: money only where the user's own key paid and the provider said what it cost. */
function stepCost(calls) {
  const own = calls.filter((call) => call.billing === "own-key");
  const priced = own.filter((call) => call.costUsd !== null);
  const parts = [];
  if (priced.length) parts.push(money(priced.reduce((sum, call) => sum + call.costUsd, 0)));
  if (own.length > priced.length) parts.push(priced.length ? `+ ${own.length - priced.length} unpriced` : "no cost reported");
  const plan = calls.filter((call) => call.billing === "plan");
  if (plan.length) parts.push(`${(plan.reduce((sum, call) => sum + (call.allowanceShare ?? 0), 0) * 100).toFixed(2)}% of plan`);
  return parts.join(" ");
}

/** Every model call Notched made for this task, across all of its receipts. */
function modelCalls(view) {
  if (!view) return "";
  const { steps, totals } = view;
  if (steps.length === 0 && view.olderReceipts === 0 && view.unreadable.length === 0) return "";
  const notes = [
    ...(view.olderReceipts ? [`${plural(view.olderReceipts, "older receipt")} of this task ${view.olderReceipts === 1 ? "doesn't" : "don't"} record model calls.`] : []),
    ...(view.unreadable.length ? [`${plural(view.unreadable.length, "receipt")} didn't verify, so ${view.unreadable.length === 1 ? "its" : "their"} calls aren't counted.`] : []),
  ];
  const own = totals.ownKeyCalls > 0
    ? `Your key: ${totals.ownKeyCalls > totals.ownKeyCallsWithoutCost ? money(totals.ownKeyCostUsd) : "no cost reported"}${totals.ownKeyCallsWithoutCost && totals.ownKeyCalls > totals.ownKeyCallsWithoutCost ? ` (+ ${plural(totals.ownKeyCallsWithoutCost, "call")} without a reported cost)` : ""}`
    : "";
  const plan = totals.planCalls > 0 ? `Plan: ${(totals.planAllowanceShare * 100).toFixed(2)}% of your allowance` : "";
  return html`
    <div class="runs-sub">
      <div class="section-head"><h3 class="runs-subtitle">Model calls</h3><span class="muted small">Notched's own steps, from the receipts</span></div>
      <div class="card list">
        ${steps.length === 0
          ? empty("No model calls recorded", "This task's receipts hold no model calls.")
          : steps.map((step) => {
            const models = [...new Set(step.calls.map((call) => `${call.provider} · ${call.model}`))];
            const inTokens = step.calls.reduce((sum, call) => sum + (call.inputTokens ?? 0), 0);
            const outTokens = step.calls.reduce((sum, call) => sum + (call.outputTokens ?? 0), 0);
            return html`
              <div class="row">
                <div>
                  <div class="row-title">${stepName(step)}${step.attempt && step.attempt > 1 ? html` <span class="muted small">stop ${step.attempt}</span>` : ""}</div>
                  <div class="row-sub">${step.calls.length === 0
                    ? "Did not answer, so no call is recorded."
                    : html`${models.join(", ")}${step.calls.length > 1 ? ` · ${plural(step.calls.length, "call")}` : ""} · ${tokens(inTokens)} in, ${tokens(outTokens)} out`}</div>
                </div>
                <div class="row-end">${step.calls.length ? html`<span class="small">${stepCost(step.calls)}</span>` : verdictPill("UNKNOWN")}</div>
              </div>`;
          })}
        ${totals.calls ? html`
          <div class="row runs-total">
            <div><div class="row-title">${plural(totals.calls, "call")} · ${tokens(totals.inputTokens)} tokens in, ${tokens(totals.outputTokens)} out</div>
            <div class="row-sub">Costs are what the provider reported for calls made with your own key. Your agent's own model use isn't visible to Notched.</div></div>
            <div class="row-end"><strong class="small">${[own, plan].filter(Boolean).join(" · ")}</strong></div>
          </div>` : ""}
      </div>
      ${notes.length ? html`<p class="muted small">${notes.join(" ")}</p>` : ""}
    </div>`;
}

/* ------------------------------------------------------------------ feedback */

function keyOf(item) {
  const target = item.attempt !== null && item.attempt !== undefined ? `attempt:${item.attempt}` : `event:${item.eventReceivedAt ?? ""}`;
  return `${item.kind}|${target}|${item.rule ?? item.requirementId ?? ""}`;
}

function itemFrom(element) {
  const attempt = element.dataset.attempt;
  return {
    kind: element.dataset.kind,
    attempt: attempt === undefined || attempt === "" ? null : Number(attempt),
    eventReceivedAt: element.dataset.event || null,
    rule: element.dataset.rule || null,
    requirementId: element.dataset.requirement || null,
  };
}

/** One quiet pair of buttons on each intervention; a note line appears only after "Wrong". Stays on this machine. */
function feedback(item, state) {
  const key = keyOf(item);
  const answer = state.answers.find((entry) => entry.key === key) ?? null;
  const attrs = html`data-kind="${item.kind}" data-attempt="${item.attempt ?? ""}" data-event="${item.eventReceivedAt ?? ""}" data-rule="${item.rule ?? ""}" data-requirement="${item.requirementId ?? ""}"`;
  const open = state.draftKey === key;
  return html`
    <div class="feedback">
      <span class="muted small">Was Notched right?</span>
      <button type="button" class="btn small ${answer?.verdict === "right" ? "primary" : "ghost"}" data-feedback="right" ${attrs} ${state.busy ? "disabled" : ""}>Right</button>
      <button type="button" class="btn small ${answer?.verdict === "wrong" ? "primary" : "ghost"}" data-feedback="wrong" ${attrs} ${state.busy ? "disabled" : ""}>Wrong</button>
      ${answer ? html`<span class="small muted">You said ${answer.verdict}${answer.note ? `: "${answer.note}"` : ""}.</span>` : ""}
      <span class="feedback-local">Stays on this machine</span>
      ${open ? html`
        <div class="feedback-note">
          <label class="field"><span>What was wrong? <span class="muted">(optional)</span></span>
            <input class="input" type="text" maxlength="500" data-note aria-label="What was wrong?"></label>
          <div class="row-end">
            <button type="button" class="btn small ghost" data-feedback="cancel" ${attrs}>Cancel</button>
            <button type="button" class="btn small primary" data-feedback="save" ${attrs} ${state.busy ? "disabled" : ""}>Save</button>
          </div>
        </div>` : ""}
    </div>`;
}
