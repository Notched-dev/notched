// Connections: which coding agents Notched is connected to on this machine, with one button each.
// Connecting changes how the agent behaves in every project, so it always shows the exact changes first and writes
// nothing until the user confirms.

import { get, post } from "../lib/api.js";
import { confirmDialog, errorNote, html, pageHead, toString } from "../lib/ui.js";

const ACTION_LABEL = { connect: "Connect", update: "Update", disconnect: "Disconnect" };

export async function render(root, ctx) {
  const data = await get("/api/connections");
  if (!ctx.isCurrent()) return;
  draw(root, data, null);

  root.addEventListener("click", async (event) => {
    const button = event.target.closest("[data-action]");
    if (!button) return;
    const action = button.dataset.action;
    const flash = root.querySelector("[data-flash]");
    button.disabled = true;
    try {
      const preview = await post("/api/connections/preview", { action });
      const ok = await confirmDialog({
        title: `${ACTION_LABEL[action]} Claude Code?`,
        lead: action === "disconnect"
          ? "Claude Code stops running Notched in your projects. This is what changes:"
          : "Notched will run in every project you open with Claude Code. This is what changes:",
        changes: preview.changes,
        confirmLabel: ACTION_LABEL[action],
        tone: action === "disconnect" ? "danger" : "primary",
      });
      if (!ok) return;
      const result = await post("/api/connections/apply", { token: preview.token, confirm: true });
      if (!ctx.isCurrent()) return;
      draw(root, result.connections, { action: result.action, done: result.done });
    } catch (error) {
      if (flash) flash.innerHTML = toString(errorNote(error));
    } finally {
      button.disabled = false;
    }
  });
}

function draw(root, data, result) {
  root.innerHTML = toString(html`
    ${pageHead({
      title: "Connections",
      lead: "The coding agents Notched works with on this machine. Connect once; Notched then runs in every project you open.",
    })}
    <div data-flash></div>
    ${result ? doneNote(result, data) : ""}
    <div class="grid connections-list">
      ${data.agents.map((agent) => (agent.id === "claude-code" ? claudeCard(agent, data) : unsupportedCard(agent)))}
    </div>`);
}

function claudeCard(agent, data) {
  const sentence = {
    connected: "Connected for every project on this machine.",
    update: "Connected, and an update is ready.",
    plugin: "Connected through the Notched plugin, in every project you open in Claude Code.",
    "not-connected": "Not connected. Notched does not run when you use Claude Code.",
  }[agent.status];
  const pill = {
    connected: html`<span class="pill pass">Connected</span>`,
    update: html`<span class="pill unknown">Update ready</span>`,
    plugin: html`<span class="pill pass">Connected</span>`,
    "not-connected": html`<span class="pill neutral">Not connected</span>`,
  }[agent.status];
  return html`
    <section class="card card-pad agent-card">
      <div class="agent-head">
        <div>
          <h2>${agent.name}</h2>
          <p class="agent-sentence">${sentence}</p>
        </div>
        ${pill}
      </div>
      ${agent.updateReason ? html`<p class="muted small">${agent.updateReason}</p>` : ""}
      ${agent.status === "plugin" ? html`<p class="muted small">Claude Code manages the plugin: update or remove it with <span class="mono">/plugin</span> in Claude Code, and change its keys there under Notched, Configure options.</p>` : ""}
      ${agent.pluginToo ? html`<div class="note warn"><span><strong>Notched is connected twice.</strong> The Notched plugin is installed as well, so it steps aside and the hooks connected here run. Keep one: Disconnect here to use only the plugin, or remove the plugin with <span class="mono">/plugin</span> in Claude Code.</span></div>` : ""}
      ${agent.projectHasOwnHooks ? html`<div class="note"><span>This project also has its own Notched hooks. Here those decide, and ${agent.status === "plugin" ? "the plugin steps" : "the machine connection steps"} aside so nothing runs twice.</span></div>` : ""}
      ${agent.projectHooksMissFailures ? html`<div class="note warn"><span><strong>This project's own hooks are older.</strong> They have no hook for failed calls, so Notched does not see commands that fail here (such as a failing test run repeated). Remove the project's Notched entries to use the machine connection.</span></div>` : ""}
      ${agent.crashes?.count ? html`<div class="note warn"><span><strong>Notched's hook crashed ${agent.crashes.count === 1 ? "once" : `${agent.crashes.count} times`} in this project in the last ${agent.crashes.days} days.</strong> Claude Code carried on without Notched's check each time. Latest (${agent.crashes.latestAt}): <span class="mono">${agent.crashes.latestError}</span>. Run <span class="mono">notched doctor</span> (or <span class="mono">pnpm notched doctor</span>) for details.</span></div>` : ""}
      ${!agent.built && agent.status !== "connected" && agent.status !== "plugin" ? html`<div class="note warn"><span><strong>Notched's hook is not built yet.</strong> Run <span class="mono">pnpm build:hook</span> in the Notched folder, then come back.</span></div>` : ""}
      ${keyNote(data, agent.status)}
      <div class="agent-actions">${actions(agent)}</div>
    </section>`;
}

/**
 * Not connected: Connect. Update ready: Update, or Disconnect. Connected: Disconnect. Connect and Update need the built hook.
 * Through the plugin: nothing here, since Claude Code installs and removes plugins.
 */
function actions(agent) {
  const needsBuild = agent.built ? "" : html`disabled`;
  if (agent.status === "not-connected") return html`<button type="button" class="btn primary" data-action="connect" ${needsBuild}>Connect</button>`;
  if (agent.status === "plugin") return "";
  if (agent.status === "update") {
    return html`<button type="button" class="btn primary" data-action="update" ${needsBuild}>Update</button>
      <button type="button" class="btn ghost danger" data-action="disconnect">Disconnect</button>`;
  }
  return html`<button type="button" class="btn ghost danger" data-action="disconnect">Disconnect</button>`;
}

function keyNote(data, status) {
  if (status === "not-connected") return "";
  const missing = data.missingKeys ?? [];
  if (missing.length === 0) return "";
  return html`<div class="note warn"><span><strong>${missing.length === 1 ? "A key is missing." : "Keys are missing."}</strong> ${missing.map((item) => `${item.usedBy.join(" and ")} ${item.usedBy.length > 1 ? "use" : "uses"} ${item.provider}, but ${item.variable} is not set.`).join(" ")} Add ${missing.length === 1 ? "it" : "them"} in <a href="#/settings">Settings</a>, or to <span class="mono">${data.keyFile}</span>. Notched never shows or sends your key anywhere but your provider.</span></div>`;
}

function unsupportedCard(agent) {
  return html`
    <section class="card card-pad agent-card is-unsupported">
      <div class="agent-head">
        <div>
          <h2>${agent.name}</h2>
          <p class="agent-sentence">${agent.text}</p>
        </div>
        <span class="pill neutral">Not supported yet</span>
      </div>
    </section>`;
}

function doneNote(result, data) {
  const claude = data.agents.find((agent) => agent.id === "claude-code");
  return html`
    <div class="note good section-tight">
      <div>
        <strong>${result.action === "disconnect" ? "Disconnected." : "Done."}</strong>
        ${result.action === "disconnect"
          ? " Claude Code stops running Notched in new sessions; restart open chats."
          : " Claude Code picks this up in new sessions; restart open chats."}
        <ul class="done-list">${(result.done ?? []).map((line) => html`<li>${line}</li>`)}</ul>
        ${result.action !== "disconnect" && data.keys.openrouter === "missing" && claude ? html`<p class="small">Still needed: an OpenRouter key in <span class="mono">${data.keyFile}</span>.</p>` : ""}
      </div>
    </div>`;
}
