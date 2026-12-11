// Account: this computer's Notched account (Notched Hosted). Sign in through the browser on notched.dev, which hands
// this Desktop a token for this computer; or paste a token. Signed in: the plan, this period's use, and sign out.
// The token itself never reaches this screen.

import { get, post } from "../lib/api.js";
import { sourceSwitch, sourceTag, switchModelSource } from "../lib/modelSource.js";
import { confirmDialog, errorNote, html, pageHead, toString } from "../lib/ui.js";

const WAIT_MS = 10 * 60_000;
const SIGNIN_NOTES = {
  connected: { tone: "pass", text: "Signed in. This computer is connected to your Notched account." },
  cancelled: { tone: "neutral", text: "Sign-in was cancelled on notched.dev. Nothing changed." },
  expired: { tone: "warn", text: "That sign-in took too long or was already used. Start again." },
  failed: { tone: "bad", text: "Sign-in did not finish: Notched Hosted did not accept the code. Start again." },
};

export async function render(root, ctx) {
  const [account, models] = await Promise.all([get("/api/hosted/account"), get("/api/settings/models")]);
  if (!ctx.isCurrent()) return;
  const arrived = ctx.query?.get("signin");
  root.innerHTML = toString(view(account, models, SIGNIN_NOTES[arrived] ?? null));
  if (arrived) history.replaceState(null, "", "#/account");
  const flash = (content) => { root.querySelector("[data-flash]").innerHTML = toString(content); };

  let waiting = null;
  const stopWaiting = () => { if (waiting) clearInterval(waiting); waiting = null; };
  // Leaving the page stops the wait; a later visit asks again.
  window.addEventListener("hashchange", stopWaiting, { once: true });

  root.addEventListener("click", async (event) => {
    if (event.target.closest("[data-signin]")) {
      try {
        const started = await post("/api/hosted/signin", {});
        root.querySelector("[data-signin-area]").innerHTML = toString(waitingNote(started));
        const startedAt = Date.now();
        const until = startedAt + WAIT_MS;
        stopWaiting();
        // The browser finishes the sign-in (often in another window); this screen notices the new account by itself.
        waiting = setInterval(async () => {
          if (!ctx.isCurrent() || Date.now() > until) return stopWaiting();
          const now = await get("/api/hosted/account").catch(() => null);
          if (now?.state === "ok") { stopWaiting(); ctx.rerender(); return; }
          // Cancelled or refused in the browser: say so here too, and offer the button again.
          const finished = now?.lastSignIn;
          if (finished && finished.at >= startedAt && finished.outcome !== "connected") {
            stopWaiting();
            const known = SIGNIN_NOTES[finished.outcome];
            root.querySelector("[data-signin-area]").innerHTML = toString(signInButtons());
            if (known) flash(note(known.tone, known.text));
          }
        }, 2000);
      } catch (error) {
        flash(errorNote(error));
      }
      return;
    }
    if (event.target.closest("[data-paste-token]")) {
      try {
        if (await pasteToken()) ctx.rerender();
      } catch (error) {
        flash(errorNote(error));
      }
      return;
    }
    if (event.target.closest("[data-signout]")) {
      try {
        const { token, changes } = await post("/api/hosted/signout/preview", {});
        if (!(await confirmDialog({ title: "Sign out on this computer?", changes, confirmLabel: "Sign out", tone: "danger" }))) return;
        const { done } = await post("/api/hosted/signout/apply", { token, confirm: true });
        ctx.rerender();
        setTimeout(() => { const place = document.querySelector("[data-flash]"); if (place) place.innerHTML = toString(note("neutral", done.join(" "))); }, 50);
      } catch (error) {
        flash(errorNote(error));
      }
      return;
    }
    const source = event.target.closest("[data-source]");
    if (source && source.getAttribute("aria-pressed") !== "true") {
      try {
        if (await switchModelSource(source.dataset.source)) ctx.rerender();
      } catch (error) {
        flash(errorNote(error));
      }
      return;
    }
    if (event.target.closest("[data-retry]")) ctx.rerender();
  });
}

function view(account, models, arrivedNote) {
  return html`
    ${pageHead({ title: "Account", lead: "Your Notched account, for Notched Hosted: Council and Supervisor without a model key of your own, within your plan." })}
    <div data-flash>${arrivedNote ? note(arrivedNote.tone, arrivedNote.text) : ""}</div>
    ${account.state === "ok" ? connectedCard(account) : account.state === "not-connected" ? signInCard() : problemCard(account)}
    ${runsOnCard(models, account)}
    <section class="card card-pad section settings-card">
      <h2>What Notched Hosted keeps</h2>
      <ul class="plain-list small">
        <li><strong>Not your prompts, answers or code.</strong> Each call goes to a model provider that stores nothing, and the answer comes straight back to this computer.</li>
        <li><strong>Only a usage line:</strong> that a call happened, which kind (fast, balanced or strong), and how much of your plan it used.</li>
        <li><strong>Runs and receipts stay here,</strong> on this computer.</li>
      </ul>
    </section>`;
}

function signInCard() {
  return html`
    <section class="card card-pad section settings-card account-card">
      <div class="agent-head">
        <div>
          <h2>Not signed in</h2>
          <p class="muted small">Sign in on notched.dev with GitHub. A first sign-in makes a free account with a small weekly allowance; no model key needed.</p>
        </div>
        <span class="pill neutral">Not connected</span>
      </div>
      <div data-signin-area class="form-foot account-actions">${signInButtons()}</div>
    </section>`;
}

function signInButtons() {
  return html`
    <button type="button" class="btn ghost" data-paste-token>Paste a token instead</button>
    <button type="button" class="btn primary" data-signin>Sign in with notched.dev</button>`;
}

function waitingNote(started) {
  return html`
    <div class="account-waiting">
      <p class="small"><strong>${started.opened ? "Finish signing in in your browser." : "Open this address in your browser to sign in:"}</strong> This screen updates by itself when you are done.</p>
      ${started.opened ? html`<p class="muted small">No browser window? Open this address: <span class="mono break">${started.url}</span></p>` : html`<p class="mono small break">${started.url}</p>`}
    </div>`;
}

function connectedCard(account) {
  const used = Math.max(0, Math.min(1, account.periodUsed));
  const ends = new Date(account.periodEndsAt);
  const tone = used >= 0.9 ? "fail" : used >= 0.7 ? "unknown" : "pass";
  return html`
    <section class="card card-pad section settings-card account-card">
      <div class="agent-head">
        <div>
          <h2>${account.account.name}</h2>
          <p class="muted small">Plan: ${account.plan} · this computer: ${account.token.label}</p>
        </div>
        <span class="pill pass">Connected</span>
      </div>
      <div class="account-usage">
        <div class="small"><strong>${Math.round(account.periodUsed * 100)}%</strong> of this week's allowance used · resets ${ends.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "short" })}</div>
        <div class="bar" role="img" aria-label="${Math.round(used * 100)}% used"><span class="${tone} u-${Math.round(used * 20) * 5}"></span></div>
      </div>
      ${account.tokenSource !== "machine" ? html`<p class="muted small">${elsewhere(account.tokenSource)}</p>` : ""}
      <div class="form-foot account-actions">
        ${account.tokenSource === "machine" ? html`<button type="button" class="btn ghost danger small" data-signout>Sign out on this computer</button>` : ""}
        <a class="btn" href="${account.manageUrl}" target="_blank" rel="noopener noreferrer">Manage on notched.dev</a>
      </div>
    </section>`;
}

function problemCard(account) {
  const rejected = account.state === "refused" && account.code === "token-invalid";
  const title = rejected ? "This computer's token is not accepted" : account.state === "refused" ? "Notched Hosted refused" : "Can't reach Notched Hosted";
  return html`
    <section class="card card-pad section settings-card account-card">
      <div class="agent-head">
        <div>
          <h2>${title}</h2>
          <p class="small ${account.state === "refused" ? "bad-text" : "muted"}">${rejected ? "It was revoked, or it belongs to an account that is off. Sign in again to get a new one." : account.message}</p>
          ${account.tokenSource && account.tokenSource !== "machine" ? html`<p class="muted small">${elsewhere(account.tokenSource)}</p>` : ""}
        </div>
        <span class="pill ${rejected ? "fail" : "neutral"}">${rejected ? "Not accepted" : "Unknown"}</span>
      </div>
      <div data-signin-area class="form-foot account-actions">
        ${account.tokenSource === "machine" ? html`<button type="button" class="btn ghost danger small" data-signout>Sign out on this computer</button>` : ""}
        ${rejected ? "" : html`<button type="button" class="btn ghost" data-retry>Try again</button>`}
        ${account.tokenSource === "machine" || account.tokenSource === "missing" ? html`<button type="button" class="btn primary" data-signin>Sign in again</button>` : ""}
      </div>
    </section>`;
}

/** Where Council and Supervisor get their models, with the switch right here: a connected account is unused on own keys. */
function runsOnCard(models, account) {
  const source = models.modelSource;
  const connected = account.state === "ok";
  const projectDecides = models.council.source === "project";
  const onHosted = source.source === "hosted";
  const text = onHosted
    ? connected ? "Council and Supervisor use this account. Each call counts toward this week's allowance." : "Council and Supervisor are set to use Notched Hosted, so they cannot run until you sign in."
    : source.source === "mixed"
      ? "Some models use this account, some use your own keys."
      : connected ? `Council and Supervisor still use ${source.label.replace(/^Your/, "your")}, so this account is not used yet. Switch to Notched Hosted to use it.` : "Council and Supervisor use your own model keys. Notched Hosted is optional.";
  return html`
    <section class="card card-pad section settings-card">
      <div class="agent-head">
        <div>
          <h2>Which models your Profiles use</h2>
          <p class="muted small">${text}</p>
        </div>
        ${sourceTag(source.source)}
      </div>
      <div class="source-row">
        ${sourceSwitch([
          { id: "own", label: "Your own keys", note: "Your provider keys; you pay the provider" },
          { id: "hosted", label: "Notched Hosted", note: "No key of your own; calls use your plan" },
        ], source.source, { disabled: projectDecides })}
      </div>
      ${projectDecides ? html`<p class="note"><span>This project has its own model settings (<span class="mono">notched.council.json</span>), so it keeps those whatever you pick here. Other projects follow this switch.</span></p>` : ""}
    </section>`;
}

function elsewhere(source) {
  if (source === "plugin") return "The Notched plugin in Claude Code holds this computer's token; change it with /plugin, then Notched, then Configure options.";
  if (source === "project") return "This project's own .env.local holds the token; it wins in this project.";
  if (source === "environment") return "The token is set in the environment, which wins everywhere; Desktop cannot sign it out.";
  return "";
}

function note(tone, text) {
  const cls = tone === "pass" ? "good" : tone === "bad" ? "bad" : tone === "warn" ? "warn" : "";
  return html`<div class="note ${cls}"><span>${text}</span></div>`;
}

/** A token from notched.dev (Account, Create a token), for when signing in through the browser is not possible. */
async function pasteToken() {
  const value = await askToken();
  if (!value) return false;
  const preview = await post("/api/settings/keys/preview", { name: "NOTCHED_HOSTED_TOKEN", value });
  if (!(await confirmDialog({ title: "Connect with this token?", lead: "Saved on this computer. The token is sent only to Notched Hosted and never shown again.", changes: preview.changes, confirmLabel: "Connect" }))) return false;
  await post("/api/settings/keys/apply", { token: preview.token, confirm: true });
  return true;
}

function askToken() {
  return new Promise((resolve) => {
    const backdrop = document.createElement("div");
    backdrop.className = "dialog-backdrop";
    backdrop.innerHTML = toString(html`
      <form class="dialog" role="dialog" aria-modal="true" aria-labelledby="token-title">
        <header><h2 id="token-title">Paste a Notched token</h2></header>
        <div class="dialog-body">
          <label class="field"><span>Notched token <span class="muted mono small">NOTCHED_HOSTED_TOKEN</span></span>
            <input class="input mono" name="token" type="password" autocomplete="off" spellcheck="false" placeholder="ntch_…" required>
          </label>
          <p class="muted small">Make one on notched.dev under Account, Tokens. It is saved in Notched's folder on this computer and only sent to Notched Hosted.</p>
        </div>
        <footer>
          <button type="button" class="btn ghost" data-choice="no">Cancel</button>
          <button type="submit" class="btn primary">Continue</button>
        </footer>
      </form>`);
    const input = backdrop.querySelector('[name="token"]');
    const close = (answer) => { input.value = ""; backdrop.remove(); document.removeEventListener("keydown", onKey); resolve(answer); };
    const onKey = (event) => { if (event.key === "Escape") close(null); };
    backdrop.addEventListener("click", (event) => {
      if (event.target === backdrop || event.target.closest?.('[data-choice="no"]')) close(null);
    });
    backdrop.querySelector("form").addEventListener("submit", (event) => {
      event.preventDefault();
      if (input.value.trim()) close(input.value.trim());
    });
    document.addEventListener("keydown", onKey);
    document.body.append(backdrop);
    input.focus();
  });
}
