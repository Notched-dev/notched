// Overview: how Notched is working for you, across every project on this machine. Numbers come from the local
// server (/api/home), which reads Notched's own records; nothing here is estimated.

import { get, post } from "../lib/api.js";
import { ago, empty, html, money, pageHead, plural, stat, toString, verdictPill } from "../lib/ui.js";

const PERIODS = [
  { id: "today", label: "Today" },
  { id: "7d", label: "7 days" },
  { id: "30d", label: "30 days" },
  { id: "all", label: "All" },
];
const SHOWN_ITEMS = 8;

export async function render(root, ctx) {
  const requested = ctx.query.get("period");
  const period = PERIODS.some((item) => item.id === requested) ? requested : "7d";
  const address = `/api/home?period=${encodeURIComponent(period)}`;
  let [home, connections, approvals] = await Promise.all([get(`${address}&quick=1`), get("/api/connections").catch(() => null), get("/api/approvals").catch(() => null)]);
  if (!ctx.isCurrent()) return;
  let asking;
  const draw = () => { root.innerHTML = toString(html`${waiting(approvals, asking)}${view(home, period, hookNote(connections), connections)}`); };
  draw();
  // Shown from memory: read again now, and draw only when something changed.
  if (home.remembered) {
    void get(address).then((fresh) => {
      const numbers = ({ remembered: _remembered, generatedAt: _generatedAt, windowStart: _windowStart, ...rest }) => JSON.stringify(rest);
      if (!ctx.isCurrent() || numbers(fresh) === numbers(home)) return;
      home = fresh;
      draw();
    }).catch((error) => {
      if (!ctx.isCurrent()) return;
      home = { ...home, notes: [`These are the last known numbers; they could not be refreshed (${error.message}).`, ...home.notes] };
      draw();
    });
  }
  root.addEventListener("click", async (event) => {
    const decide = event.target.closest("[data-decide]");
    if (decide) {
      try {
        const preview = await post("/api/approvals/preview", { id: decide.dataset.id, decision: decide.dataset.decide });
        asking = { id: decide.dataset.id, decision: decide.dataset.decide, token: preview.token, change: preview.change };
      } catch (error) { asking = { id: decide.dataset.id, error: error.message }; }
      draw();
      return;
    }
    if (event.target.closest("[data-confirm-decision]") && asking?.token) {
      try { Object.assign(approvals, await post("/api/approvals/apply", { token: asking.token, confirm: true })); asking = undefined; } catch (error) { asking = { id: asking.id, error: error.message }; }
      draw();
      return;
    }
    if (event.target.closest("[data-cancel-decision]")) { asking = undefined; draw(); return; }
    const button = event.target.closest("[data-period]");
    if (button) ctx.navigate(`#/overview?period=${button.dataset.period}`);
  });
}

/**
 * Before the first run: what is still needed, in order. Not connected: connect. Connected but a key missing: Notched
 * runs and checks, but Council and Supervisor wait for the key. Ready: the next prompt shows up here.
 */
function firstRun(connections) {
  const agent = connections?.agents?.find((item) => item.id === "claude-code");
  const connected = agent && agent.status !== "not-connected";
  const missing = connections?.missingKeys ?? [];
  const what = "this screen shows the tasks it checked, the problems it caught before your agent could finish, and what it cost.";
  if (!connected) return empty("Nothing to show yet", html`<p class="muted">Once Notched runs alongside your coding agent, ${what} <a href="#/connections">Connect your agent</a> to start.</p>`);
  if (missing.length > 0) {
    const users = [...new Set(missing.flatMap((item) => item.usedBy))].join(" and ");
    return empty("One step left: add a key", html`<p class="muted">Claude Code is connected, so Notched already runs your project's checks before your agent finishes. ${users} also need ${missing.map((item) => item.variable).join(" and ")}: <a href="#/settings">add it in Settings</a>. After your next prompt in Claude Code, ${what}</p>`);
  }
  return empty("Ready", html`<p class="muted">Claude Code is connected and your keys are set. Send a prompt in Claude Code in any project; then ${what}</p>`);
}

/** Projects run the hook installed in Claude Code; when it is older than this Notched, say so first. */
function hookNote(connections) {
  const agent = connections?.agents?.find((item) => item.id === "claude-code");
  if (agent?.status !== "update") return "";
  return html`<div class="note warn"><span><strong>Claude Code runs an older Notched hook.</strong> ${agent.updateReason ?? ""} What this screen and the Library describe may not match what runs until you <a href="#/connections">update it on Connections</a>.</span></div>`;
}

function view(home, period, note = "", connections = null) {
  const head = pageHead({
    title: "Overview",
    lead: "How Notched is working for you, across every project on this machine.",
    actions: html`<div class="seg" role="group" aria-label="Period">${PERIODS.map((item) => html`<button type="button" data-period="${item.id}" aria-pressed="${item.id === period ? "true" : "false"}">${item.label}</button>`)}</div>`,
  });
  if (home.totals.tasks === 0 && home.projects.length === 0) {
    return html`${head}${note}
      <div class="card">${firstRun(connections)}</div>
      ${notesFold(home.notes)}`;
  }
  return html`${head}${note}
    ${stats(home)}
    ${results(home)}
    ${caught(home)}
    ${where(home)}
    ${notesFold(home.notes)}`;
}

function stats(home) {
  const { totals, caught: found, feedback, cost } = home;
  const tasksNote = totals.tasks === 0 ? `No tasks ${periodWords(home)}.` : `of ${plural(totals.tasks, "task")} · ${totals.notChecked} not checked`;
  const caughtNote = found.count === 0 ? "Nothing needed stopping." : "Stops blocked and actions stopped before your agent could finish.";
  const right = feedback ? feedback.answered - feedback.wrong : 0;
  const spent = money(cost.userPaidUsd);
  const costNote = [
    cost.hostedCalls > 0 ? `Your own keys only: ${plural(cost.hostedCalls, "call")} on Notched Hosted ${cost.hostedCalls === 1 ? "is" : "are"} part of your plan.` : "",
    cost.callsWithoutCost > 0 ? `${plural(cost.callsWithoutCost, "own-key call")} did not report a cost.` : "",
    cost.councilMedianSeconds !== null ? `Council takes ${cost.councilMedianSeconds} s per prompt (median of ${cost.councilRuns}).` : "",
  ].filter(Boolean).join(" ");
  return html`
    <div class="grid grid-4 overview-stats">
      ${stat({ label: "Tasks checked", value: String(totals.checked), note: tasksNote })}
      ${stat({ label: "Problems caught before finishing", value: String(found.count), note: caughtNote })}
      ${feedback
        ? stat({ label: "Was Notched right?", value: `${right} of ${feedback.answered}`, note: feedback.wrong ? `marked right · ${feedback.wrong} marked wrong` : "marked right" })
        : stat({ label: "Was Notched right?", value: "No answers yet", quiet: true, note: "Mark blocks Right or Wrong in Runs." })}
      ${spent
        ? stat({ label: "Spent on your own keys", value: spent, note: costNote || "Provider-reported cost of Notched's model calls." })
        : stat({ label: "Spent on your own keys", value: "No cost reported", quiet: true, note: costNote || undefined })}
    </div>`;
}

function results(home) {
  const { totals } = home;
  if (totals.tasks === 0) return "";
  const segments = [
    { key: "pass", count: totals.passed, label: "Passed", verdict: "PASS" },
    { key: "fail", count: totals.failed, label: "Failed", verdict: "FAIL" },
    { key: "unknown", count: totals.notSure, label: "Not sure", verdict: "UNKNOWN" },
    { key: "neutral", count: totals.notChecked, label: "Not checked", verdict: "SKIPPED" },
  ];
  return html`
    <section class="section card card-pad">
      <div class="section-head"><h2 class="section-title">What happened to ${plural(totals.tasks, "task")}</h2><span class="muted small">${home.periodLabel}</span></div>
      <div class="bar overview-bar" role="img" aria-label="${segments.map((segment) => `${segment.count} ${segment.label.toLowerCase()}`).join(", ")}">
        ${segments.filter((segment) => segment.count > 0).map((segment) => html`<span class="${segment.key} ${widthClass(segment.count, totals.tasks)}"></span>`)}
      </div>
      <div class="overview-legend">
        ${segments.map((segment) => html`<span>${verdictPill(segment.verdict)} <strong>${segment.count}</strong></span>`)}
      </div>
      <p class="muted small overview-explain">"Not checked" means Notched had nothing to check at the end: no files changed, no checks found, or the task is still running. It is never counted as passed.</p>
    </section>`;
}

function caught(home) {
  const items = home.caught.items;
  return html`
    <section class="section">
      <div class="section-head"><h2 class="section-title">Caught before finishing</h2>${home.caught.count ? html`<span class="muted small">${plural(home.caught.count, "time")} ${periodWords(home)}</span>` : ""}</div>
      <div class="card">
        ${items.length === 0
          ? empty("Nothing caught", "When Notched stops a failing finish or a risky action, it shows up here.")
          : html`<div class="list">${items.slice(0, SHOWN_ITEMS).map((item) => html`
              <a class="row" href="#/run/${encodeURIComponent(item.runId)}?project=${encodeURIComponent(item.project)}">
                <div>
                  <div class="row-title">${item.what}</div>
                  <div class="row-sub">${item.projectName} · ${ago(item.when)}${item.kind === "stop-blocked" && item.attempts > 1 ? ` · stopped ${item.attempts} times` : ""}</div>
                </div>
                <div class="row-end"><span class="tag">${item.kind === "stop-blocked" ? "Finish blocked" : "Action stopped"}</span></div>
              </a>`)}</div>
            ${home.caught.count > Math.min(items.length, SHOWN_ITEMS) ? html`<div class="overview-more muted small">${home.caught.count - Math.min(items.length, SHOWN_ITEMS)} more in <a href="#/runs">Runs</a>.</div>` : ""}`}
      </div>
    </section>`;
}

function where(home) {
  const edition = home.edition;
  return html`
    <section class="section">
      <div class="section-head">
        <h2 class="section-title">Where Notched ran</h2>
        <a class="btn small ghost" href="#/library">${edition.state === "ok" ? "Change Profile" : "Choose a Profile"}</a>
      </div>
      <div class="card">
        <div class="overview-edition card-pad">
          ${edition.state === "ok"
            ? html`<span class="muted small">In use</span> <strong>${shortEdition(edition.editionName)}</strong> <span class="muted small">· ${sourceText(edition.source)}</span>`
            : html`<span class="muted small">No Profile in use. Notched runs only its basic checks until you choose one in the <a href="#/library">Library</a>.</span>`}
        </div>
        ${home.projects.length === 0
          ? empty("No projects yet")
          : html`<div class="list">${home.projects.map((project) => html`
              <div class="row">
                <div>
                  <div class="row-title">${project.name}</div>
                  <div class="row-sub"><span class="mono">${project.path}</span>${project.lastRunAt ? ` · ${ago(project.lastRunAt)}` : ""} · <a href="#/notes?project=${encodeURIComponent(project.path)}">What Notched learned</a></div>
                </div>
                <div class="row-end">
                  ${project.editionName ? html`<span class="tag">${shortEdition(project.editionName)}</span>` : html`<span class="muted small">No Profile</span>`}
                  ${project.lastVerdict ? verdictPill(project.lastVerdict) : html`<span class="muted small">No result yet</span>`}
                </div>
              </div>`)}</div>`}
      </div>
    </section>`;
}

/** Changes the Supervisor stopped that only the user may allow (which checks run). Shown first, since an agent is waiting. */
function waiting(approvals, asking) {
  if (!approvals || approvals.pending.length === 0) return "";
  return html`
    <section class="section">
      <div class="section-head"><h2 class="section-title">Waiting for you</h2></div>
      <div class="card"><div class="list">${approvals.pending.map((item) => html`
        <div class="row">
          <div>
            <div class="row-title">The agent wants to change ${item.path}</div>
            <div class="row-sub">${item.reason} · <span class="mono">${item.project}</span> · ${ago(item.requestedAt)}</div>
          </div>
          <div class="row-end">
            ${asking && asking.id === item.id
              ? asking.error
                ? html`<span class="muted small">${asking.error}</span>`
                : html`<span class="muted small">${asking.change}</span> <button class="btn small" data-confirm-decision>${asking.decision === "allow" ? "Allow" : "Deny"}</button> <button class="btn small ghost" data-cancel-decision>Back</button>`
              : html`<button class="btn small" data-decide="allow" data-id="${item.id}">Allow once</button> <button class="btn small ghost" data-decide="deny" data-id="${item.id}">Deny</button>`}
          </div>
        </div>`)}</div></div>
    </section>`;
}

function notesFold(notes) {
  if (!notes || notes.length === 0) return "";
  return html`
    <details class="fold section">
      <summary>Some records could not be read (${notes.length})</summary>
      <ul class="small muted">${notes.map((note) => html`<li>${note}</li>`)}</ul>
    </details>`;
}

/** Rounds a share to the nearest 5% for a fixed width class (the CSP blocks inline widths). Never 0 when count > 0. */
function widthClass(count, total) {
  if (!total || count <= 0) return "w-0";
  const step = Math.min(100, Math.max(5, Math.round((count / total) * 20) * 5));
  return `w-${step}`;
}

function shortEdition(name) {
  // "Bugfix: Proof First · General · Notch 2" reads as "Bugfix: Proof First · Notch 2" here; the sector says nothing new.
  const parts = String(name ?? "").split(" · ");
  return parts.length === 3 && parts[1] === "General" ? `${parts[0]} · ${parts[2]}` : String(name ?? "");
}

function sourceText(source) {
  if (source === "machine-default") return "default for every project";
  if (source === "machine-project") return "chosen for this project";
  if (source === "project") return "set by the project's own file";
  return "";
}

function periodWords(home) {
  if (home.period === "today") return "today";
  if (home.period === "7d") return "in the last 7 days";
  if (home.period === "30d") return "in the last 30 days";
  return "so far";
}
