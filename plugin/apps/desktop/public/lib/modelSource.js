// Where models run: the user's own keys or Notched Hosted. Shared by Settings, a Profile's page and the Library, so
// the same words, tags and fix buttons appear everywhere. A fix button is a link to the exact place in Settings:
// "Connect account" opens Hosted's connect form, "Add <provider> key" opens that key's form.

import { post } from "./api.js";
import { confirmDialog, html } from "./ui.js";

/** Preview, confirm and save a switch between own keys and Notched Hosted. Resolves true when it was saved. */
export async function switchModelSource(target) {
  const { token, changes } = await post("/api/settings/model-source/preview", { target });
  const ok = await confirmDialog({
    title: target === "hosted" ? "Run every Profile's models on Notched Hosted?" : "Run every Profile's models on your own keys?",
    lead: "For every Profile on this machine, except Profiles with models of their own and projects with their own settings files.",
    changes,
    confirmLabel: "Switch",
  });
  if (!ok) return false;
  await post("/api/settings/model-source/apply", { token, confirm: true });
  return true;
}

/** A small tag: which source a Profile or the machine runs on. */
export function sourceTag(source) {
  if (source === "hosted") return html`<span class="tag source-tag hosted" title="Models run on Notched Hosted, within your plan">Hosted</span>`;
  if (source === "own") return html`<span class="tag source-tag own" title="Models run on your own keys">Your keys</span>`;
  if (source === "mixed") return html`<span class="tag source-tag mixed" title="Some models on Notched Hosted, some on your own keys">Hosted + your keys</span>`;
  return "";
}

/** Where to fix one missing setting. */
export function fixHref(fix) {
  return fix.kind === "hosted" ? "#/account" : `#/settings?fix=${encodeURIComponent(fix.variables[0] ?? "")}`;
}

/** One button per missing thing, each going straight to where it is fixed. */
export function fixButtons(fixes = []) {
  if (!fixes.length) return "";
  return html`<div class="fix-list">${fixes.map((fix) => html`
    <div class="fix-line">
      <span class="small">${fix.kind === "hosted"
        ? html`<strong>Notched Hosted isn't connected</strong>, so ${fix.users.join(" and ")} cannot run.`
        : html`<strong>No ${fix.providerName} ${fix.kind}</strong>, so ${fix.users.join(" and ")} cannot run.`}</span>
      <a class="btn small primary" href="${fixHref(fix)}">${fix.action}</a>
    </div>`)}</div>`;
}

/**
 * The switch between own keys and Notched Hosted. `options` are { id, label, note? }; the pressed one is `current`.
 * Buttons carry data-source="<id>"; the page handles the click (preview, confirm, save).
 */
export function sourceSwitch(options, current, { disabled = false } = {}) {
  return html`<div class="seg source-switch" role="group" aria-label="Models run on">${options.map((option) => html`
    <button type="button" data-source="${option.id}" aria-pressed="${option.id === current}" ${disabled ? "disabled" : ""} title="${option.note ?? ""}">${option.label}</button>`)}</div>`;
}
