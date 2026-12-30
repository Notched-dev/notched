// Settings: the truth about this machine, and the place to set it up. Is Notched installed; which providers have a
// key (where it is found, never the key itself) with a way to add, replace, or remove one; and which models Council
// and Supervisor use. Every save shows exactly what will change and writes nothing until you confirm.

import { get, post } from "../lib/api.js";
import { fixButtons, sourceSwitch, sourceTag as modelSourceTag, switchModelSource } from "../lib/modelSource.js";
import { confirmDialog, errorNote, html, pageHead, toString } from "../lib/ui.js";

const MEMBER_NAMES = { judge: "Judge", pragmatist: "Pragmatist", visionary: "Visionary" };

export async function render(root, ctx) {
  const [settings, models, chicken] = await Promise.all([get("/api/settings"), get("/api/settings/models"), get("/api/chicken")]);
  if (!ctx.isCurrent()) return;
  root.innerHTML = toString(view(settings, models, chicken));
  const flash = (content) => { root.querySelector("[data-flash]").innerHTML = toString(content); };
  showAllowance(root, models);

  // Arriving from a fix button elsewhere ("Connect account", "Add OpenRouter key"): go to that place and open its form.
  // Older links to connect Notched Hosted here: the account lives on its own screen now.
  if (ctx.query?.get("connect") === "hosted") return ctx.navigate("#/account");
  const target = ctx.query?.get("fix");
  if (target) {
    const place = root.querySelector(`[data-variable="${CSS.escape(target)}"]`);
    if (place) {
      place.scrollIntoView({ block: "center" });
      place.classList.add("arrived");
      setTimeout(() => place.classList.remove("arrived"), 2400);
    }
    // Opened once: the address is cleaned so a rerender after saving does not open it again.
    history.replaceState(null, "", "#/settings");
    setTimeout(async () => {
      try {
        const saved = await openKeyForm(models, target);
        if (saved) ctx.rerender();
      } catch (error) {
        flash(errorNote(error));
      }
    }, 150);
  }

  // Kind models are ids on the Supervisor's provider; another provider would not know them, so they start empty again.
  root.addEventListener("change", async (event) => {
    if (event.target.matches?.("[data-show-chicken]")) {
      try {
        await post("/api/chicken", { show: event.target.checked });
      } catch (error) {
        event.target.checked = !event.target.checked;
        flash(errorNote(error));
      }
      return;
    }
    if (!event.target.matches?.('[name="supervisor-provider"]')) return;
    for (const input of root.querySelectorAll('[name^="supervisor-kind-"]')) input.value = "";
  });

  root.addEventListener("click", async (event) => {
    const source = event.target.closest("[data-source]");
    if (source && source.getAttribute("aria-pressed") !== "true") {
      try {
        if (await switchModelSource(source.dataset.source)) ctx.rerender();
      } catch (error) {
        flash(errorNote(error));
      }
      return;
    }
    const button = event.target.closest("[data-key-action]");
    if (button) {
      const [action, name] = button.dataset.keyAction.split("|");
      try {
        if (await editSetting(action, name, button.dataset.secret === "true")) ctx.rerender();
      } catch (error) {
        flash(errorNote(error));
      }
      return;
    }
    const save = event.target.closest("[data-save]");
    if (save) {
      event.preventDefault();
      const kind = save.dataset.save;
      try {
        const settingsValue = kind === "council" ? readCouncilForm(root, models.council.settings) : readSupervisorForm(root);
        const { token, changes } = await post(`/api/settings/${kind}/preview`, { settings: settingsValue });
        const ok = await confirmDialog({ title: kind === "council" ? "Save Council settings?" : "Save Supervisor settings?", lead: "Saved on this machine. Projects with their own settings file keep theirs.", changes, confirmLabel: "Save" });
        if (!ok) return;
        await post(`/api/settings/${kind}/apply`, { token, confirm: true });
        ctx.rerender();
      } catch (error) {
        flash(errorNote(error));
      }
    }
  });
}

// ------------------------------------------------------------------ view

function view(settings, models, chicken) {
  return html`
    ${pageHead({ title: "Settings", lead: "What Notched uses on this machine. Keys stay on this machine and are only sent to the provider they belong to." })}
    <div data-flash></div>
    ${installCard(settings.install, settings.plugin)}
    ${sourceCard(models)}
    ${hostedCard(models)}
    ${providersCard(models)}
    <div class="section settings-head">
      <h2>Defaults for every Profile</h2>
      <p class="muted small">The models every Profile starts from. A Profile can have its own: open it in the <a href="#/library">Library</a> and change its models there.</p>
    </div>
    <section class="grid grid-2">
      ${councilCard(models)}
      ${supervisorCard(models)}
    </section>
    <section class="card card-pad section settings-card">
      <h2>The chicken</h2>
      <label class="chicken-switch"><input type="checkbox" data-show-chicken ${chicken.show ? "checked" : ""}> Show the chicken</label>
      <p class="muted small">The chicken is your agent. In Runs it loses its head when Notched sees it delete a test, make one check less, or change a check. Notched gives it a head.</p>
    </section>
    <section class="card card-pad section settings-card">
      <h2>Notched's folder</h2>
      <p class="muted small">Notched is set up once for the whole machine. Projects need no Notched files; your Profile choices, keys, and settings live in <span class="mono">${models.notchedHome}</span>.</p>
    </section>`;
}

function installCard(install, plugin) {
  // The plugin counts only without `notched install`: with both, the installed hooks run and the plugin steps aside.
  const viaPlugin = install.machine === "none" && plugin;
  const sentence = install.machine === "current" ? "Notched is installed for every project on this machine."
    : install.machine === "outdated" ? "Notched is installed for this machine, but its hooks are out of date."
      : viaPlugin ? "Notched runs in Claude Code through the Notched plugin."
        : "Notched is not installed for this machine yet.";
  const pill = install.machine === "current" ? html`<span class="pill pass">Installed</span>`
    : install.machine === "outdated" ? html`<span class="pill unknown">Out of date</span>`
      : viaPlugin ? html`<span class="pill pass">Plugin</span>` : html`<span class="pill neutral">Not installed</span>`;
  return html`
    <section class="card card-pad settings-card">
      <div class="agent-head">
        <div>
          <h2>${sentence}</h2>
          ${install.projectHasOwnHooks ? html`<p class="muted small">This project has its own Notched hooks; here those decide, and ${viaPlugin ? "the plugin steps" : "the machine hooks step"} aside.</p>` : ""}
        </div>
        ${pill}
      </div>
      <p class="muted small">${viaPlugin ? html`Claude Code manages the plugin: update or remove it with <span class="mono">/plugin</span> in Claude Code.` : html`Connect, update, or disconnect on <a href="#/connections">Connections</a>.`}</p>
    </section>`;
}

/** Where every Profile's models run: the switch, what it is now, and what is missing. */
function sourceCard(models) {
  const view = models.modelSource;
  const projectDecides = models.council.source === "project";
  return html`
    <section class="card card-pad section settings-card source-card">
      <div class="agent-head">
        <div>
          <h2>Models run on</h2>
          <p class="muted small">Council (planning) and Supervisor (reviews) call a model. Use your own provider keys, and pay the provider yourself, or Notched Hosted, with no key of your own, within your plan. A Profile can be set apart on its own page.</p>
        </div>
        ${modelSourceTag(view.source)}
      </div>
      <div class="source-row">
        ${sourceSwitch([
          { id: "own", label: "Your own keys", note: "Your provider keys; you pay the provider" },
          { id: "hosted", label: "Notched Hosted", note: "No key of your own; calls use your plan" },
        ], view.source, { disabled: projectDecides })}
        ${view.source === "hosted" ? "" : html`<span class="small muted">${view.label}${view.source === "mixed" ? " (set by hand below)" : ""}</span>`}
      </div>
      ${projectDecides ? html`<p class="note"><span>This project has its own <span class="mono">notched.council.json</span>, which decides here.</span></p>` : ""}
      ${fixButtons(view.fixes)}
    </section>`;
}

/** The Notched account: connected or not, this week's use of the plan, and Connect / Disconnect. */
function hostedCard(models) {
  const hosted = models.providers.find((provider) => provider.id === "hosted");
  const viaPlugin = hosted?.variables.some((variable) => variable.source === "plugin");
  const used = models.modelSource.source !== "own" && models.modelSource.source !== "none";
  return html`
    <section class="card card-pad section settings-card hosted-card" id="hosted">
      <div class="agent-head">
        <div>
          <h2>Notched Hosted account</h2>
          <p class="muted small">Early access: Council and Supervisor without a model key of your own. Notched's server stores no prompt or answer; your receipts stay on this computer.</p>
        </div>
        ${models.hosted.connected ? html`<span class="pill pass">Connected</span>` : html`<span class="pill ${used ? "fail" : "neutral"}">Not connected</span>`}
      </div>
      ${models.hosted.connected ? html`<p class="small" data-allowance>${viaPlugin ? "Connected in the Notched plugin's settings in Claude Code." : "Checking this week's use…"}</p>` : used ? html`<p class="muted small">Models are set to run on Hosted, so they cannot run until you sign in.</p>` : ""}
      <div class="form-foot hosted-actions">
        <a class="btn ${models.hosted.connected ? "small" : "primary"}" href="#/account">${models.hosted.connected ? "Account" : "Sign in"}</a>
      </div>
    </section>`;
}

/** Fills in this period's use of the plan, asked of Notched's server only now that it is shown. */
async function showAllowance(root, models) {
  const place = root.querySelector("[data-allowance]");
  if (!place || !models.hosted.connected || place.textContent.startsWith("Connected in")) return;
  try {
    const allowance = await get("/api/hosted/allowance");
    place.innerHTML = toString(allowanceLine(allowance));
  } catch (error) {
    place.textContent = "This week's use could not be read.";
  }
}

function allowanceLine(allowance) {
  if (allowance.state === "ok") {
    const ends = new Date(allowance.periodEndsAt);
    return html`<strong>${Math.round(allowance.periodUsed * 100)}%</strong> of this week's allowance used · resets ${ends.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "short" })} · plan: ${allowance.plan}`;
  }
  if (allowance.state === "refused") return html`<span class="bad-text">${allowance.message}</span>${allowance.code === "token-invalid" ? html` <a href="#/account">Sign in again</a>` : ""}`;
  if (allowance.state === "unreachable") return html`<span class="muted">${allowance.message}</span>`;
  return html`<span class="muted">Not connected.</span>`;
}

function providersCard(models) {
  return html`
    <section class="card section">
      <div class="card-pad settings-head">
        <h2>Your own keys</h2>
        <p class="muted small">Add a key for any provider you want Notched to use. Notched never shows a key again, only where it is found.</p>
      </div>
      <div class="list">${models.providers.filter((provider) => provider.id !== "hosted").map((provider) => providerRow(provider, usedBy(models, provider.id)))}</div>
    </section>`;
}

/** Who on this machine uses a provider: the Council members and judge, the quick check, Supervisor. */
function usedBy(models, providerId) {
  const council = models.council?.settings;
  const supervisor = models.supervisor?.settings;
  const users = [];
  if ((council?.members ?? []).some((member) => member.provider === providerId)) users.push("Council");
  // The quick check tries its models in order; the first is the one it prefers, the rest answer when it has no key.
  const triage = council?.triage?.models ?? [];
  if (triage[0]?.provider === providerId && !users.includes("Council")) users.push("the quick check (first choice)");
  if (supervisor?.provider === providerId) users.push("Supervisor");
  return users;
}

/** A provider that Council or Supervisor needs stands out until it has its key; the quick check's is optional. */
function tagFor(provider, users, ready) {
  const needed = users.filter((user) => !user.startsWith("the quick check"));
  if (needed.length) return html`<span class="tag ${ready ? "" : "accent"}">${ready ? "Used by" : "Needed by"} ${needed.join(" and ")}</span>`;
  if (users.length) return html`<span class="tag">Optional: the quick check's first choice</span>`;
  return "";
}

function providerRow(provider, users = []) {
  const ready = provider.variables.every((variable) => variable.source !== "missing" || (!provider.keyRequired && variable.secret) || variable.name === "JEV_BASE_URL");
  return html`
    <div class="row provider-row">
      <div>
        <div class="row-title">${provider.name} ${tagFor(provider, users, ready)}</div>
        <div class="row-sub">${provider.note}${provider.reportsCost ? "" : " Cost is not reported by this provider; Notched shows tokens."}</div>
        ${provider.variables.filter((variable) => variable.name !== "JEV_BASE_URL").map((variable) => html`
          <div class="variable" data-variable="${variable.name}">
            <span class="mono small">${variable.name}</span>
            <span class="muted small">${variable.source === "missing" ? (variable.secret && !provider.keyRequired ? "not set (optional)" : "not set") : variable.where}</span>
            <span class="variable-actions">
              ${variable.source === "plugin" ? "" : html`<button type="button" class="btn small" data-key-action="set|${variable.name}" data-secret="${variable.secret}">${variable.source === "missing" ? (variable.secret ? "Add key" : "Set") : (variable.secret ? "Replace key" : "Change")}</button>`}
              ${variable.source === "machine" ? html`<button type="button" class="btn small ghost danger" data-key-action="remove|${variable.name}" data-secret="${variable.secret}">Remove</button>` : ""}
            </span>
          </div>`)}
      </div>
      <div class="row-end">${ready ? html`<span class="pill pass">Ready</span>` : html`<span class="pill neutral">Not set up</span>`}</div>
    </div>`;
}

function providerOptions(models, selected, { allow }) {
  return models.providers.map((provider) => {
    const reason = allow(provider);
    return html`<option value="${provider.id}" ${provider.id === selected ? "selected" : ""} ${reason === true ? "" : "disabled"}>${provider.name}${reason === true ? "" : ` (${reason})`}</option>`;
  });
}

function councilCard(models) {
  const config = models.council;
  const intro = html`<div class="agent-head"><h2>Council</h2><span class="tag">${sourceTag(config)}</span></div>
    <p class="muted small">Plans each prompt before your agent starts. A quick check first decides whether planning is needed.</p>`;
  if (config.source === "project") return html`<div class="card card-pad settings-card">${intro}<p class="note">This project has its own <span class="mono">notched.council.json</span>, which decides here. Edit that file in the project.</p></div>`;
  if (!config.settings) return html`<div class="card card-pad settings-card">${intro}<p class="note warn">${config.problem ?? "No Council settings are available to start from."}</p></div>`;
  const settings = config.settings;
  const runtime = new Set(models.councilRuntimeProviders);
  const memberAllow = (provider) => (!provider.structured ? "yes/no only" : runtime.has(provider.id) ? true : "Council can use it after the next update");
  const triage = settings.triage?.models ?? [];
  // Any provider Council runs can triage: Jev answers with a calibrated confidence (so it can skip planning); any other
  // model gives a plain yes/no, after which Council still plans.
  const triageAllow = () => (provider) => (runtime.has(provider.id) ? true : "not available");
  return html`
    <form class="card card-pad settings-card settings-form" data-form="council">
      ${intro}
      ${settings.members.map((member) => html`
        <fieldset class="model-line">
          <legend>${MEMBER_NAMES[member.id] ?? member.id}</legend>
          <select class="input" name="member-provider-${member.id}" aria-label="${MEMBER_NAMES[member.id]} provider">${providerOptions(models, member.provider, { allow: memberAllow })}</select>
          <input class="input mono" name="member-model-${member.id}" value="${member.model}" aria-label="${MEMBER_NAMES[member.id]} model" spellcheck="false">
        </fieldset>`)}
      <fieldset class="model-line">
        <legend>Quick check <span class="tag accent">Jev recommended</span></legend>
        <select class="input" name="triage-provider-0">${providerOptions(models, triage[0]?.provider ?? "jev", { allow: triageAllow(0) })}</select>
        <input class="input mono" name="triage-model-0" value="${triage[0]?.model ?? "jev-latest"}" spellcheck="false">
      </fieldset>
      <fieldset class="model-line">
        <legend>If the quick check is unavailable</legend>
        <select class="input" name="triage-provider-1">${providerOptions(models, triage[1]?.provider ?? "openrouter", { allow: triageAllow(1) })}</select>
        <input class="input mono" name="triage-model-1" value="${triage[1]?.model ?? ""}" spellcheck="false">
      </fieldset>
      <div class="budget-grid">
        ${numberField("council-maxTotalTokens", "Tokens per prompt", settings.budgets.maxTotalTokens, 1)}
        ${numberField("council-maxCostUsd", "Max $ per prompt", settings.budgets.maxCostUsd, 0.001)}
        ${numberField("council-maxTimeSeconds", "Max seconds", Math.round(settings.budgets.maxTimeMs / 1000), 1)}
        ${numberField("council-threshold", "Check confidence", settings.triage?.confidenceThreshold ?? 0.85, 0.01)}
      </div>
      <p class="muted small">Council runs on any provider in the list that has a key. Only OpenRouter reports what each call cost; the others show tokens. Jev is for the quick check: it answers yes or no with a calibrated confidence, so only Jev can skip planning.</p>
      <div class="form-foot"><button type="submit" class="btn primary" data-save="council">${config.isDefault ? "Save these settings" : "Save Council settings"}</button></div>
    </form>`;
}

function supervisorCard(models) {
  const config = models.supervisor;
  const intro = html`<div class="agent-head"><h2>Supervisor</h2><span class="tag">${sourceTag(config)}</span></div>
    <p class="muted small">While the agent works, Supervisor follows fixed rules. A model is called only by Notch 3's final review and by Profile steps that ask for one: a judgment at the stop, or a look when a rule flags the run.</p>`;
  if (config.source === "project") return html`<div class="card card-pad settings-card">${intro}<p class="note">This project has its own <span class="mono">notched.supervisor.json</span>, which decides here. Edit that file in the project.</p></div>`;
  if (!config.settings) return html`<div class="card card-pad settings-card">${intro}<p class="note warn">${config.problem ?? "No Supervisor settings are available to start from."}</p></div>`;
  const settings = config.settings;
  return html`
    <form class="card card-pad settings-card settings-form" data-form="supervisor">
      ${intro}
      <fieldset class="model-line">
        <legend>Final review model</legend>
        <select class="input" name="supervisor-provider">${providerOptions(models, settings.provider, { allow: (provider) => (provider.structured ? true : "yes/no only") })}</select>
        <input class="input mono" name="supervisor-model" value="${settings.model}" spellcheck="false">
      </fieldset>
      <fieldset class="model-kinds">
        <legend>Models for Profiles that ask for a kind <span class="muted small">(optional, same provider; empty uses the model above)</span></legend>
        ${["fast", "balanced", "strong"].map((kind) => html`
          <label class="kind-line"><span>${kind}</span><input class="input mono" name="supervisor-kind-${kind}" value="${settings.kinds?.[kind] ?? ""}" placeholder="${settings.model}" spellcheck="false"></label>`)}
      </fieldset>
      <div class="budget-grid">
        ${numberField("supervisor-maxTotalTokens", "Tokens per review", settings.budgets.maxTotalTokens, 1)}
        ${numberField("supervisor-maxCostUsd", "Max $ per review", settings.budgets.maxCostUsd, 0.001)}
        ${numberField("supervisor-maxTimeSeconds", "Max seconds", Math.round(settings.budgets.maxTimeMs / 1000), 1)}
        ${numberField("supervisor-maxOutputTokens", "Answer tokens", settings.budgets.maxOutputTokens, 1)}
      </div>
      <input type="hidden" name="supervisor-maxDiffChars" value="${settings.maxDiffChars}">
      <div class="form-foot"><button type="submit" class="btn primary" data-save="supervisor">${config.isDefault ? "Save these settings" : "Save Supervisor settings"}</button></div>
    </form>`;
}

function numberField(name, label, value, step) {
  return html`<label class="field"><span>${label}</span><input class="input" type="number" name="${name}" value="${value}" step="${step}" min="0"></label>`;
}

function sourceTag(config) {
  if (config.source === "project") return "This project's file";
  if (config.source === "machine") return "This machine";
  return "Not set up yet";
}

// ------------------------------------------------------------------ forms

function field(root, name) {
  return root.querySelector(`[name="${name}"]`)?.value ?? "";
}

function readCouncilForm(root, current) {
  const form = root.querySelector('[data-form="council"]');
  const models = [0, 1]
    .map((index) => ({ provider: field(form, `triage-provider-${index}`), model: field(form, `triage-model-${index}`).trim() }))
    .filter((item) => item.model);
  return {
    schemaVersion: "notched.council/2",
    tier: "cheap",
    budgets: {
      maxTotalTokens: Number(field(form, "council-maxTotalTokens")),
      maxCostUsd: Number(field(form, "council-maxCostUsd")),
      maxTimeMs: Math.round(Number(field(form, "council-maxTimeSeconds")) * 1000),
      maxOutputTokensPerCall: current.budgets.maxOutputTokensPerCall,
    },
    members: current.members.map((member) => ({ id: member.id, provider: field(form, `member-provider-${member.id}`), model: field(form, `member-model-${member.id}`).trim() })),
    triage: { confidenceThreshold: Number(field(form, "council-threshold")), models },
  };
}

/** The kind fields that were filled in, as { kinds }, or nothing when all are empty. */
function kindsFrom(form) {
  const kinds = Object.fromEntries(["fast", "balanced", "strong"].map((kind) => [kind, field(form, `supervisor-kind-${kind}`).trim()]).filter(([, model]) => model));
  return Object.keys(kinds).length ? { kinds } : {};
}

function readSupervisorForm(root) {
  const form = root.querySelector('[data-form="supervisor"]');
  return {
    schemaVersion: "notched.supervisor/1",
    provider: field(form, "supervisor-provider"),
    model: field(form, "supervisor-model").trim(),
    ...kindsFrom(form),
    budgets: {
      maxTotalTokens: Number(field(form, "supervisor-maxTotalTokens")),
      maxCostUsd: Number(field(form, "supervisor-maxCostUsd")),
      maxTimeMs: Math.round(Number(field(form, "supervisor-maxTimeSeconds")) * 1000),
      maxOutputTokens: Number(field(form, "supervisor-maxOutputTokens")),
    },
    maxDiffChars: Number(field(form, "supervisor-maxDiffChars")),
  };
}

// ------------------------------------------------------------------ keys

/** The add-key form for one setting, reached from a fix button ("Add OpenRouter key"). */
async function openKeyForm(models, name) {
  const variable = models.providers.flatMap((provider) => provider.variables).find((item) => item.name === name);
  if (!variable || variable.source === "plugin") return false;
  return editSetting("set", name, variable.secret);
}

/** Add, replace, or remove one setting. The value is typed into a password field, sent once, and never shown again. */
async function editSetting(action, name, secret) {
  if (action === "remove") {
    const { token, changes } = await post("/api/settings/keys/preview", { name, remove: true });
    if (!(await confirmDialog({ title: `Remove ${name}?`, changes, confirmLabel: "Remove", tone: "danger" }))) return false;
    await post("/api/settings/keys/apply", { token, confirm: true });
    return true;
  }
  const value = await askValue(name, secret);
  if (value === null) return false;
  const { token, changes } = await post("/api/settings/keys/preview", { name, value });
  if (!(await confirmDialog({ title: `Save ${name}?`, changes, confirmLabel: "Save" }))) return false;
  await post("/api/settings/keys/apply", { token, confirm: true });
  return true;
}

function askValue(name, secret) {
  return new Promise((resolve) => {
    const backdrop = document.createElement("div");
    backdrop.className = "dialog-backdrop";
    backdrop.innerHTML = toString(html`
      <form class="dialog" role="dialog" aria-modal="true" aria-labelledby="value-title">
        <header><h2 id="value-title">${secret ? "Add a key" : "Set a value"}</h2></header>
        <div class="dialog-body">
          <label class="field"><span class="mono">${name}</span>
            <input class="input mono" name="value" type="${secret ? "password" : "text"}" autocomplete="off" spellcheck="false" required>
          </label>
          ${secret ? html`<p class="muted small">Saved in Notched's folder on this machine and only sent to this provider. It is not shown again.</p>` : ""}
        </div>
        <footer>
          <button type="button" class="btn ghost" data-choice="no">Cancel</button>
          <button type="submit" class="btn primary">Continue</button>
        </footer>
      </form>`);
    const input = backdrop.querySelector("input");
    const close = (answer) => { input.value = ""; backdrop.remove(); document.removeEventListener("keydown", onKey); resolve(answer); };
    const onKey = (event) => { if (event.key === "Escape") close(null); };
    backdrop.addEventListener("click", (event) => {
      if (event.target === backdrop || event.target.closest?.('[data-choice="no"]')) close(null);
    });
    backdrop.querySelector("form").addEventListener("submit", (event) => {
      event.preventDefault();
      const value = input.value.trim();
      if (value) close(value);
    });
    document.addEventListener("keydown", onKey);
    document.body.append(backdrop);
    input.focus();
  });
}
