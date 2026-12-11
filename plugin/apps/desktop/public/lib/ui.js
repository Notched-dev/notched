// Shared building blocks for every screen. Views build HTML with the `html` tag, which escapes every interpolated
// value unless it was made by `html` itself (or `raw`). Words for verdicts live here so every screen says the same.

const SAFE = Symbol("safe-html");

export function raw(value) {
  return { [SAFE]: true, value: String(value) };
}

export function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function part(value) {
  if (value === null || value === undefined || value === false) return "";
  if (Array.isArray(value)) return value.map(part).join("");
  if (typeof value === "object" && value[SAFE]) return value.value;
  return escapeHtml(value);
}

/** Tagged template: `html\`<p>${text}</p>\`` escapes `text`; nested `html` results and arrays of them pass through. */
export function html(strings, ...values) {
  let out = strings[0];
  values.forEach((value, index) => { out += part(value) + strings[index + 1]; });
  return raw(out);
}

export function toString(value) {
  return part(value);
}

// ------------------------------------------------------------------ words

/** One vocabulary for verdicts everywhere. UNKNOWN is "Not sure", amber, never green. */
export const VERDICT = {
  PASS: { word: "Passed", tone: "pass" },
  FAIL: { word: "Failed", tone: "fail" },
  UNKNOWN: { word: "Not sure", tone: "unknown" },
  SKIPPED: { word: "Not checked", tone: "neutral" },
  NOT_CHECKED: { word: "Not checked", tone: "neutral" },
};

export function verdictPill(verdict) {
  const entry = VERDICT[verdict] ?? { word: verdict ? String(verdict) : "No result", tone: "neutral" };
  return html`<span class="pill ${entry.tone}">${entry.word}</span>`;
}

export function notMeasured(text = "Not measured yet") {
  return html`<span class="muted">${text}</span>`;
}

// ------------------------------------------------------------------ formatting

export function plural(count, one, many = `${one}s`) {
  return `${count} ${count === 1 ? one : many}`;
}

export function money(usd) {
  if (typeof usd !== "number" || !Number.isFinite(usd)) return undefined;
  if (usd === 0) return "$0";
  // Single model calls can cost a few millionths of a dollar; "$0.0000" would read as free.
  if (usd < 0.0001) return "under $0.0001";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

export function seconds(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return undefined;
  const s = ms / 1000;
  return s < 10 ? `${s.toFixed(1)} s` : `${Math.round(s)} s`;
}

export function ago(iso) {
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return "";
  const diff = Math.max(0, Date.now() - time);
  const minutes = Math.round(diff / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  return days === 1 ? "yesterday" : `${days} days ago`;
}

export function when(iso) {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "";
  return date.toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

export function folderName(path) {
  const parts = String(path ?? "").split(/[\\/]/).filter(Boolean);
  return parts.at(-1) ?? String(path ?? "");
}

// ------------------------------------------------------------------ pieces

export function pageHead({ title, lead, back, actions }) {
  return html`
    ${back ? html`<a class="back" href="${back.href}">← ${back.label}</a>` : ""}
    <div class="page-head">
      <div>
        <h1>${title}</h1>
        ${lead ? html`<p>${lead}</p>` : ""}
      </div>
      ${actions ? html`<div class="row-end">${actions}</div>` : ""}
    </div>`;
}

export function stat({ label, value, note, quiet }) {
  return html`
    <div class="card stat">
      <div class="stat-label">${label}</div>
      <div class="stat-value ${quiet ? "is-quiet" : ""}">${value}</div>
      ${note ? html`<div class="stat-note">${note}</div>` : ""}
    </div>`;
}

export function empty(title, text) {
  return html`<div class="empty"><strong>${title}</strong>${text ?? ""}</div>`;
}

export function errorNote(error) {
  const message = error instanceof Error ? error.message : String(error);
  return html`<div class="note bad"><span><strong>Could not load this.</strong> ${message}</span></div>`;
}

export function loading() {
  return html`<div class="grid"><div class="skeleton"></div><div class="skeleton tall"></div></div>`;
}

/**
 * A modal that asks before anything is written. `changes` is a list of plain sentences. Resolves true when the user
 * confirms, false when they cancel or close it.
 */
export function confirmDialog({ title, lead, changes = [], confirmLabel = "Save", cancelLabel = "Cancel", tone = "primary" }) {
  return new Promise((resolve) => {
    const backdrop = document.createElement("div");
    backdrop.className = "dialog-backdrop";
    backdrop.innerHTML = toString(html`
      <div class="dialog" role="dialog" aria-modal="true" aria-labelledby="dialog-title">
        <header><h2 id="dialog-title">${title}</h2></header>
        <div class="dialog-body">
          ${lead ? html`<p>${lead}</p>` : ""}
          ${changes.length ? html`<ul class="change-list">${changes.map((change) => html`<li>${change}</li>`)}</ul>` : ""}
        </div>
        <footer>
          <button type="button" class="btn ghost" data-choice="no">${cancelLabel}</button>
          <button type="button" class="btn ${tone}" data-choice="yes">${confirmLabel}</button>
        </footer>
      </div>`);
    const close = (answer) => {
      backdrop.remove();
      document.removeEventListener("keydown", onKey);
      resolve(answer);
    };
    const onKey = (event) => { if (event.key === "Escape") close(false); };
    backdrop.addEventListener("click", (event) => {
      const choice = event.target.closest?.("[data-choice]")?.dataset.choice;
      if (choice) close(choice === "yes");
      else if (event.target === backdrop) close(false);
    });
    document.addEventListener("keydown", onKey);
    document.body.append(backdrop);
    backdrop.querySelector('[data-choice="yes"]').focus();
  });
}

/** Simple line icons for the navigation (stroke = currentColor). */
export const ICONS = {
  overview: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M2 13.5h12M4 11V7m4 4V3m4 8V5.5"/></svg>',
  library: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="2.5" y="2.5" width="3" height="11" rx="1"/><rect x="6.5" y="2.5" width="3" height="11" rx="1"/><path d="m11 3.2 2.6.7-2.4 9.3-2.5-.7"/></svg>',
  runs: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M4 1.8h8v12.4l-2-1.2-2 1.2-2-1.2-2 1.2z"/><path d="M6 5.5h4M6 8.5h4"/></svg>',
  activity: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M1.5 8h3l2-5 3 10 2-5h3"/></svg>',
  connections: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M6 10 10 6M5 7.5 3.6 8.9a2.5 2.5 0 0 0 3.5 3.5L8.5 11m-1-6 1.4-1.4a2.5 2.5 0 0 1 3.5 3.5L11 8.5"/></svg>',
  account: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="8" cy="5.5" r="2.7"/><path d="M2.8 14c.6-2.6 2.7-4.2 5.2-4.2s4.6 1.6 5.2 4.2"/></svg>',
  settings: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="8" cy="8" r="2.2"/><path d="M8 1.8v1.6m0 9.2v1.6M1.8 8h1.6m9.2 0h1.6M3.6 3.6l1.1 1.1m6.6 6.6 1.1 1.1m0-8.8-1.1 1.1m-6.6 6.6-1.1 1.1"/></svg>',
};
