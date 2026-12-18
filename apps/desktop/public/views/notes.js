// What Notched has learned about a project: short notes from earlier runs (how its checks behave, where agents
// drifted, where checks keep failing). They stay on this machine; the Council and Supervisor read them when they plan
// and steer. Forgetting one is the usual two steps: ask, then confirm.

import { get, post } from "../lib/api.js";
import { ago, empty, html, pageHead, plural, toString } from "../lib/ui.js";

const ORDER = ["correction", "check", "drift", "hotspot", "layout"];

export async function render(root, ctx) {
  const project = ctx.query.get("project") ?? "";
  const data = await get(`/api/project-notes${project ? `?${new URLSearchParams({ project })}` : ""}`);
  if (!ctx.isCurrent()) return;
  let asking;
  const draw = (view) => { root.innerHTML = toString(page(view, asking)); };
  draw(data);
  root.addEventListener("click", async (event) => {
    const forget = event.target.closest("[data-forget]");
    const keep = event.target.closest("[data-keep]");
    const confirm = event.target.closest("[data-confirm]");
    const cancel = event.target.closest("[data-cancel]");
    try {
      if (forget || keep) {
        const action = keep ? "keep" : "forget";
        const id = keep ? keep.dataset.keep : forget.dataset.forget;
        const preview = await post(`/api/project-notes/${action}/preview`, { project, id });
        asking = { id, action, token: preview.token, change: preview.change };
        draw(data);
      } else if (confirm && asking) {
        const next = await post(`/api/project-notes/${asking.action}/apply`, { token: asking.token, confirm: true });
        asking = undefined;
        Object.assign(data, next);
        draw(data);
      } else if (cancel) {
        asking = undefined;
        draw(data);
      }
    } catch (error) {
      asking = undefined;
      draw(data);
      root.insertAdjacentHTML("afterbegin", toString(html`<div class="note warn">${error.message}</div>`));
    }
  });
}

function page(data, asking) {
  const suggestions = data.notes.filter((note) => note.suggested);
  const groups = ORDER.map((kind) => data.notes.filter((note) => note.kind === kind && !note.suggested)).filter((group) => group.length > 0);
  return html`
    ${pageHead({
      title: `What Notched learned in ${data.project.name}`,
      lead: "Short notes from earlier runs. The Council reads them when it plans and the Supervisor when it steers, so later runs fit this project better. They are kept on this machine only, outside the project, and never in receipts.",
      back: { href: "#/overview", label: "Overview" },
    })}
    ${suggestions.length === 0 ? "" : html`
      <section class="section">
        <div class="section-head"><h2 class="section-title">Keep these as rules for this project?</h2></div>
        <p class="muted small">You said these in a prompt, and they sound like they should hold every time. Nothing here reaches a model until you keep it.</p>
        <div class="card"><div class="list">${suggestions.map((note) => html`
          <div class="row">
            <div>
              <div class="row-title">${note.text}</div>
              <div class="row-sub">From your prompt · ${ago(note.lastSeen)}</div>
            </div>
            <div class="row-end">
              ${asking && asking.id === note.id
                ? html`<span class="muted small">${asking.change}</span> <button class="btn small" data-confirm>${asking.action === "keep" ? "Keep" : "Dismiss"}</button> <button class="btn small ghost" data-cancel>Back</button>`
                : html`<button class="btn small" data-keep="${note.id}">Keep</button> <button class="btn small ghost" data-forget="${note.id}">Dismiss</button>`}
            </div>
          </div>`)}</div></div>
      </section>`}
    ${data.notes.length === 0
      ? empty("Nothing learned yet", "Notes appear after runs: how long the checks take and how often they fail, and what the Supervisor had to correct.")
      : groups.map((group) => html`
        <section class="section">
          <div class="section-head"><h2 class="section-title">${group[0].kindLabel}</h2></div>
          <div class="card"><div class="list">${group.map((note) => html`
            <div class="row">
              <div>
                <div class="row-title">${note.text}</div>
                <div class="row-sub">${note.byYou ? "Written by you" : `Seen in ${plural(note.runs, "run")}`} · last ${ago(note.lastSeen)}${note.shownToModels ? "" : " · not shown to models until a second run sees it"}</div>
              </div>
              <div class="row-end">
                ${asking && asking.id === note.id
                  ? html`<span class="muted small">${asking.change}</span> <button class="btn small" data-confirm>Forget</button> <button class="btn small ghost" data-cancel>Keep</button>`
                  : html`<button class="btn small ghost" data-forget="${note.id}">Forget</button>`}
              </div>
            </div>`)}</div></div>
        </section>`)}`;
}
