// A Profile's page: what it is, its strictness levels side by side, how the open level works step by step, and what
// it needs here. Looking is this page; using is one click on a level's Use button (Undo puts the previous default
// back). "Use in one project…" is the slower path, with a preview and a confirm.
//
// The page also shows and edits the models this Profile runs with: the defaults every Profile shares, or this
// Profile's own (saved apart, layered over the defaults). A Profile that runs on Notched's servers only describes what
// it does; its models and instructions are Notched's.

import { get, post } from "../lib/api.js";
import { choiceKey, claudeCodeCheck, editionKey, ladder, loadLibrary, orderedEditions, profileHref, publisherName, shortName, showToast, sourceWords, useEdition, useEverywhere, words } from "../lib/editions.js";
import { fixButtons, sourceSwitch, sourceTag } from "../lib/modelSource.js";
import { confirmDialog, empty, errorNote, folderName, html, pageHead, toString } from "../lib/ui.js";

const MEMBER_NAMES = { judge: "Judge", pragmatist: "Pragmatist", visionary: "Visionary" };

export async function render(root, ctx) {
  const [profileId, version, requested] = ctx.params;
  if (!profileId || !version) {
    root.innerHTML = toString(html`<div class="card">${empty("No Profile chosen", "Open one from the Library.")}</div>`);
    return;
  }
  const library = await loadLibrary();
  if (!ctx.isCurrent()) return;
  const entry = (library.entries ?? []).find((item) => item.profileId === profileId && item.version === version);
  if (!entry) {
    root.innerHTML = toString(html`${back()}<div class="card">${empty("This Profile is not in the library", `${profileId} ${version} is not on this machine.`)}</div>`);
    return;
  }
  const levels = orderedEditions(entry);
  const inUseKey = library.choice?.state === "ok" ? choiceKey(library.choice) : undefined;
  const intensity = levels.find((item) => item.id === requested)
    ?? levels.find((item) => editionKey(entry, item) === inUseKey)
    ?? levels.find((item) => item.id === entry.defaultIntensityId)
    ?? levels[0];
  const [page, models] = await Promise.all([
    get(`/api/profile?${new URLSearchParams({ profileId, version, intensityId: intensity.id })}`),
    runsHere(entry) ? get(`/api/profile-settings?${new URLSearchParams({ profileId })}`).catch((error) => ({ error: error.message })) : null,
  ]);
  if (!ctx.isCurrent()) return;
  draw(root, { library, entry, levels, intensity, page, inUseKey, models });

  root.addEventListener("click", async (event) => {
    const flash = (content) => { root.querySelector("[data-flash]").innerHTML = toString(content); };
    const now = event.target.closest("[data-use-now]");
    if (now) {
      const level = levels.find((item) => editionKey(entry, item) === now.dataset.useNow);
      if (!level) return;
      now.disabled = true;
      try {
        const { undo } = await useEverywhere({ entry, intensity: level, previous: library.choice });
        showToast(`Now using ${shortName(entry, level)} for every project.${ownChoiceNote(library)}`, { undo, onUndone: () => ctx.rerender() });
        ctx.rerender();
      } catch (error) {
        now.disabled = false;
        flash(errorNote(error));
      }
      return;
    }
    const source = event.target.closest("[data-source]");
    if (source && source.getAttribute("aria-pressed") !== "true") {
      const target = source.dataset.source;
      try {
        const { token, changes } = await post("/api/profile-settings/source/preview", { profileId: entry.profileId, profileName: entry.displayName, target });
        const ok = await confirmDialog({
          title: target === "hosted" ? `Run ${entry.displayName} on Notched Hosted?` : target === "own" ? `Run ${entry.displayName} on your own keys?` : `${entry.displayName}: the same as every Profile?`,
          lead: "For this Profile only, every version and strictness level, on this machine. Other Profiles keep theirs.",
          changes,
          confirmLabel: "Switch",
        });
        if (!ok) return;
        await post("/api/profile-settings/apply", { token, confirm: true });
        ctx.rerender();
      } catch (error) {
        flash(errorNote(error));
      }
      return;
    }
    const saveModels = event.target.closest("[data-save-models]");
    if (saveModels) {
      event.preventDefault();
      try {
        const reset = saveModels.dataset.saveModels === "reset";
        const sections = reset ? { council: null, supervisor: null } : readModelsForm(root, models);
        const { token, changes } = await post("/api/profile-settings/preview", { profileId: entry.profileId, profileName: entry.displayName, ...sections });
        const ok = await confirmDialog({
          title: reset ? `Use the default models for ${entry.displayName}?` : `Save models for ${entry.displayName}?`,
          lead: "Saved on this machine, for this Profile only, every version and strictness level. Other Profiles keep theirs.",
          changes,
          confirmLabel: reset ? "Use the defaults" : "Save",
        });
        if (!ok) return;
        await post("/api/profile-settings/apply", { token, confirm: true });
        ctx.rerender();
      } catch (error) {
        flash(errorNote(error));
      }
      return;
    }
    if (event.target.closest("[data-use-project]")) {
      try {
        if (await useEdition({ entry, intensity, projects: page.projects })) ctx.rerender();
      } catch (error) {
        flash(errorNote(error));
      }
    }
  });
}

function back() {
  return html`<a class="back" href="#/library">← Library</a>`;
}

/** Projects that keep their own choice when the default changes, in a few words (or nothing). */
function ownChoiceNote(library) {
  const own = (library.projects ?? []).filter((project) => project.choice?.state === "ok" && project.choice.source !== "machine-default" && project.exists !== false);
  return own.length ? ` ${own.length === 1 ? `${own[0].name} keeps its own choice.` : `${own.length} projects keep their own choice.`}` : "";
}

function draw(root, { library, entry, levels, intensity, page, inUseKey, models }) {
  const newer = newerVersion(library.entries ?? [], entry);
  const columns = levels.map((level) => {
    const check = claudeCodeCheck(library, entry, level);
    return { entry, intensity: level, inUse: editionKey(entry, level) === inUseKey, isDefault: level.id === entry.defaultIntensityId, blocked: check && !check.runs ? check.reason : undefined };
  });
  root.innerHTML = toString(html`
    ${pageHead({
      title: entry.displayName,
      lead: entry.summary ?? entry.description ?? "",
      back: { href: "#/library", label: "Library" },
    })}
    <div data-flash></div>
    <div class="edition-about">
      <div class="edition-about-tags">
        <span class="muted small">${publisherName(entry.publisherId)} · version ${entry.version}${entry.source === "installed" ? " · installed" : ""}</span>
        ${(entry.useCases ?? []).map((use) => html`<span class="tag accent">${words(use)}</span>`)}
        ${entry.sector && entry.sector !== "general" ? html`<span class="tag">${words(entry.sector)} projects</span>` : ""}
      </div>
      ${newer ? html`<p class="lib-older small">Older version. <a href="${profileHref(newer)}">${newer.version}</a> is in the library; projects that chose ${entry.version} keep it until you change their choice.</p>` : ""}
    </div>
    ${inUseLine(library, entry, levels, inUseKey)}
    ${runsOnCard(entry, models, intensity)}
    <section class="card profile section">
      <div class="card-pad profile-levels-head">
        <h2>Strictness</h2>
        <p class="muted small">How much this Profile does, level by level. Rows that differ are marked. <strong>Use</strong> makes a level the default for every project; you can undo it.</p>
      </div>
      ${ladder(columns, { selectedId: intensity.id })}
    </section>
    <div class="edition-layout section">
      <div class="edition-main">
        <section class="card card-pad">
          <div class="level-tabs" role="tablist" aria-label="Strictness">
            ${levels.map((level) => html`<a role="tab" class="level-tab ${level.id === intensity.id ? "active" : ""}" aria-selected="${level.id === intensity.id}" href="${profileHref(entry, level)}">${level.label}</a>`)}
          </div>
          <h2>How ${intensity.label} works</h2>
          <p class="muted small">What happens each time you give your agent a task.</p>
          ${entry.format === "notched.profile/2" ? flowByMoment(intensity) : html`<div class="flow">${flowSteps(intensity).map(flowStep)}</div>`}
        </section>
        ${modelsCard(entry, models)}
      </div>
      <aside class="edition-side">
        ${needsCard(page.needs ?? [], intensity, usesModels(entry, intensity) ? models?.modelSource?.fixes ?? [] : [])}
        <section class="card card-pad">
          <h2>Only in one project</h2>
          <p class="muted small">Use ${intensity.label} in one project and keep the default everywhere else.</p>
          <button type="button" class="btn small" data-use-project ${page.usable === false ? "disabled" : ""}>Use in one project…</button>
        </section>
        ${projectsCard(page.projects ?? [], entry, intensity)}
        <section class="card card-pad">
          <details class="fold">
            <summary>Details</summary>
            <dl class="kv edition-details">
              <dt>Version</dt><dd>${entry.version}</dd>
              <dt>Publisher</dt><dd>${publisherName(entry.publisherId)}</dd>
              <dt>Id</dt><dd class="mono">${intensity.editionId}</dd>
              <dt>Source</dt><dd>${entry.source === "built-in" ? "Built in" : "Installed"}</dd>
              <dt>Fingerprint</dt><dd class="mono">${entry.packageHash}</dd>
            </dl>
          </details>
        </section>
      </aside>
    </div>`);
}

function inUseLine(library, entry, levels, inUseKey) {
  const here = levels.find((level) => editionKey(entry, level) === inUseKey);
  if (here) return html`<div class="note good edition-in-use"><span><strong>In use:</strong> ${here.label} · ${sourceWords(library.choice.source)}</span></div>`;
  return "";
}

/** A newer version of the same Profile in the library, or undefined when this is the newest. */
function newerVersion(entries, entry) {
  const parts = (version) => version.split(".").map(Number);
  const compare = (a, b) => parts(a)[0] - parts(b)[0] || parts(a)[1] - parts(b)[1];
  const latest = entries.filter((item) => item.profileId === entry.profileId).sort((a, b) => compare(b.version, a.version))[0];
  return latest && compare(latest.version, entry.version) > 0 ? latest : undefined;
}

/** The steps of a task at this level, on or off, using the package's own step summaries where they exist. */
function flowSteps(intensity) {
  const steps = intensity.steps ?? [];
  const council = steps.find((step) => step.role === "council");
  const builder = steps.find((step) => step.role === "builder");
  const live = steps.find((step) => step.role === "supervisor" && (step.settings?.review ?? "live") === "live");
  const gate = steps.find((step) => step.role === "gate");
  const review = steps.find((step) => step.role === "supervisor" && step.settings?.review === "final");
  return [
    { title: "Plans", on: Boolean(council), text: council?.summary ?? "A small Council turns your request into to-dos." },
    { title: "Your agent works", on: true, text: builder?.summary ?? "Your agent does the work as usual." },
    { title: "Watched", on: Boolean(live), text: live?.summary ?? "Supervisor watches the agent while it works." },
    { title: "Checked", on: Boolean(gate), text: gate?.summary ?? "Notched runs your project's checks itself." },
    { title: "Claims reviewed", on: Boolean(review), text: review?.summary ?? "Supervisor checks the agent's claims against what actually happened." },
  ];
}

function flowStep(step, index) {
  return html`
    <div class="flow-step ${step.on ? "" : "off"}">
      <div class="flow-dot">${index + 1}</div>
      <div>
        <h4>${step.title}${step.on ? "" : html` <span class="tag">Not at this level</span>`}</h4>
        <p>${step.text}</p>
      </div>
    </div>`;
}

const MOMENTS = [
  { id: "prompt", title: "When you send a prompt" },
  { id: "tool", title: "At each tool call" },
  { id: "stop", title: "When the agent wants to finish" },
];

/** A v2 Profile's blocks at this level, moment by moment, in plain words (prepared by the server; no prompt text). */
function flowByMoment(intensity) {
  const flow = intensity.flow ?? { nodes: [] };
  if (flow.problem) return html`<div class="note bad"><span>This level could not be read: ${flow.problem}</span></div>`;
  return html`<div class="moments">${MOMENTS.map((moment) => {
    const nodes = flow.nodes.filter((node) => node.moment === moment.id);
    return html`
      <div class="moment">
        <h3 class="moment-title">${moment.title}</h3>
        ${nodes.length === 0
          ? html`<p class="muted small">Nothing at this moment.</p>`
          : html`<ol class="moment-blocks">${nodes.map(blockItem)}</ol>`}
      </div>`;
  })}</div>`;
}

function blockItem(node) {
  const tags = [];
  if (node.type === "guard") tags.push(html`<span class="tag">Notched checks itself</span>`);
  if (node.type === "evaluator" || node.type === "supervisor-model") tags.push(html`<span class="tag">Model judgment</span>`);
  if (node.model) tags.push(html`<span class="tag">${node.model}</span>`);
  if (node.sealed) tags.push(html`<span class="tag">Instructions kept on Notched's server</span>`);
  if (node.blocks === "fail") tags.push(html`<span class="tag accent">Stops the agent when it fails</span>`);
  if (node.blocks === "unknown") tags.push(html`<span class="tag accent">Stops the agent when not sure</span>`);
  if (node.blocks === "never") tags.push(html`<span class="tag">Only reports</span>`);
  return html`
    <li class="moment-block ${node.type === "unsupported" ? "off" : ""}">
      <div class="moment-block-title">${node.title}</div>
      ${node.detail ? html`<div class="small muted">${node.detail}</div>` : ""}
      ${node.when ? html`<div class="small moment-when">${node.when}</div>` : ""}
      ${tags.length ? html`<div class="moment-tags">${tags}</div>` : ""}
    </li>`;
}

function needsCard(needs, intensity, fixes = []) {
  // A missing key or account is shown once, as a fix button; the general list keeps everything else.
  const rest = fixes.length ? needs.filter((need) => !/^No .* was found, so /.test(need)) : needs;
  return html`
    <section class="card card-pad">
      <h2>What ${intensity.label} needs here</h2>
      ${rest.length === 0 && fixes.length === 0
        ? html`<div class="note good"><span>Nothing extra needed on this machine.</span></div>`
        : rest.length ? html`<ul class="change-list">${rest.map((need) => html`<li>${need}</li>`)}</ul>` : ""}
      ${fixButtons(fixes)}
    </section>`;
}

/** Whether this level calls a model at all (Light calls none, so a missing key does not stop it). */
function usesModels(entry, intensity) {
  if (entry.format === "notched.profile/2") return (intensity.flow?.nodes ?? []).some((node) => ["triage", "council", "supervisor-model", "evaluator"].includes(node.type));
  return (intensity.steps ?? []).some((step) => step.role === "council" || (step.role === "supervisor" && step.settings?.review === "final"));
}

/**
 * Where this Profile's models run, as a switch: the same as every Profile, your own keys, or Notched Hosted. Missing
 * keys or a missing Notched account show as buttons that go straight to where they are added.
 */
function runsOnCard(entry, models, intensity) {
  if (!runsHere(entry) || !models || models.error || !models.modelSource) return "";
  const view = models.modelSource;
  const machine = view.machine;
  const projectDecides = models.council.source === "project" || models.supervisor.source === "project";
  const current = view.own ? view.source : "default";
  const machineWords = machine.source === "hosted" ? "Notched Hosted" : machine.source === "own" ? "your keys" : machine.source === "mixed" ? "mixed" : "not set up";
  return html`
    <section class="card card-pad section runs-on">
      <div class="runs-on-head">
        <div>
          <h2>Models run on ${sourceTag(view.source)}</h2>
          <p class="muted small">${view.label}${view.own ? " · this Profile's own choice" : " · the same as every Profile"}${usesModels(entry, intensity) ? "" : html` · ${intensity.label} calls no model`}</p>
        </div>
        ${sourceSwitch([
          { id: "default", label: `Same as every Profile (${machineWords})`, note: "Follow Settings" },
          { id: "own", label: "Your own keys", note: "Your provider keys; you pay the provider" },
          { id: "hosted", label: "Notched Hosted", note: "No key of your own; calls use your plan" },
        ], current, { disabled: projectDecides })}
      </div>
      ${projectDecides ? html`<p class="note"><span>This project has its own settings file, which decides here whatever this Profile sets.</span></p>` : ""}
      ${fixButtons(view.fixes)}
    </section>`;
}

/** Projects that made their own choice (on this machine or in their own file), so a default change doesn't surprise. */
function projectsCard(projects, entry, intensity) {
  const own = projects.filter((project) => project.choice?.state === "ok" && project.choice.source !== "machine-default");
  if (own.length === 0) return "";
  return html`
    <section class="card">
      <div class="card-pad edition-card-head"><h2>Projects with their own choice</h2></div>
      <div class="list">${own.map((project) => html`
        <div class="row">
          <div>
            <div class="row-title">${project.name || folderName(project.path)}</div>
            <div class="row-sub">${sourceWords(project.choice.source)}</div>
            <div class="own-choice-tag">${choiceKey(project.choice) === editionKey(entry, intensity) ? html`<span class="tag accent">This level</span>` : html`<span class="tag">${project.choice.editionName}</span>`}</div>
          </div>
        </div>`)}
      </div>
    </section>`;
}

// ------------------------------------------------------------------ models

/** A Profile whose steps run on this machine (its models and settings can be shown and changed here). */
function runsHere(entry) {
  return (entry.executionModes ?? ["local"]).includes("local");
}

/** Which models plan and review when this Profile runs, editable for this Profile only. */
function modelsCard(entry, models) {
  const head = (tag) => html`<div class="agent-head"><h2>Models</h2>${tag ? html`<span class="tag">${tag}</span>` : ""}</div>`;
  if (!runsHere(entry)) {
    return html`
      <section class="card card-pad section">
        ${head("Runs on Notched's servers")}
        <p class="muted small">This Profile runs on Notched's servers, which choose its models. What each step does is described above; how it does it stays on Notched's servers.</p>
      </section>`;
  }
  if (!models || models.error) return html`<section class="card card-pad section">${head()}${errorNote(new Error(models?.error ?? "The models could not be read."))}</section>`;
  const own = models.council.own || models.supervisor.own;
  const allow = (check) => (provider) => (check(provider) === true ? "" : "disabled");
  const options = (selected, check) => models.providers.map((provider) => {
    const reason = check(provider);
    return html`<option value="${provider.id}" ${provider.id === selected ? "selected" : ""} ${allow(check)(provider)}>${provider.name}${reason === true ? "" : ` (${reason})`}</option>`;
  });
  const runtime = new Set(models.councilRuntimeProviders);
  const memberCheck = (provider) => (!provider.structured ? "yes/no only" : runtime.has(provider.id) ? true : "not available");
  const supervisorCheck = (provider) => (provider.structured ? true : "yes/no only");
  const council = models.council.effective;
  const supervisor = models.supervisor.effective;
  const sameAsMachine = (a, b) => a && b && a.provider === b.provider && a.model === b.model;
  const projectNote = (part, file) => (models[part].source === "project" ? html`<div class="note"><span>This project has its own <span class="mono">${file}</span>, which decides here whatever this Profile sets.</span></div>` : "");
  return html`
    <section class="card card-pad section settings-form" data-models-form>
      ${head(own ? "This Profile's own" : "Same as every Profile")}
      <p class="muted small">Which models plan and review when this Profile runs. A change here is for this Profile only; <a href="#/settings">Settings</a> holds the defaults every Profile starts from. Budgets are the same for every Profile.</p>
      ${models.problem ? html`<div class="note bad"><span>${models.problem}</span></div>` : ""}
      <h3 class="models-part">Council <span class="muted small">plans each prompt</span></h3>
      ${projectNote("council", "notched.council.json")}
      ${council ? council.members.map((member) => {
        const machine = models.council.machine?.members.find((item) => item.id === member.id);
        return html`
        <fieldset class="model-line">
          <legend>${MEMBER_NAMES[member.id] ?? member.id}${sameAsMachine(member, machine) ? "" : html` <span class="tag accent">This Profile</span>`}</legend>
          <select class="input" name="member-provider-${member.id}" aria-label="${MEMBER_NAMES[member.id]} provider" ${models.council.source === "project" ? "disabled" : ""}>${options(member.provider, memberCheck)}</select>
          <input class="input mono" name="member-model-${member.id}" value="${member.model}" aria-label="${MEMBER_NAMES[member.id]} model" spellcheck="false" ${models.council.source === "project" ? "disabled" : ""}>
        </fieldset>`;
      }) : html`<p class="muted small">Council isn't set up on this machine yet. Set it up in <a href="#/settings">Settings</a>.</p>`}
      <h3 class="models-part">Supervisor <span class="muted small">reviews the work when a step asks for a model</span></h3>
      ${projectNote("supervisor", "notched.supervisor.json")}
      ${supervisor ? html`
        <fieldset class="model-line">
          <legend>Review model${sameAsMachine(supervisor, models.supervisor.machine) ? "" : html` <span class="tag accent">This Profile</span>`}</legend>
          <select class="input" name="supervisor-provider" aria-label="Supervisor provider" ${models.supervisor.source === "project" ? "disabled" : ""}>${options(supervisor.provider, supervisorCheck)}</select>
          <input class="input mono" name="supervisor-model" value="${supervisor.model}" aria-label="Supervisor model" spellcheck="false" ${models.supervisor.source === "project" ? "disabled" : ""}>
        </fieldset>` : html`<p class="muted small">Supervisor isn't set up on this machine yet. Set it up in <a href="#/settings">Settings</a>.</p>`}
      ${models.council.source === "project" && models.supervisor.source === "project" ? "" : html`<div class="form-foot models-foot">
        ${own ? html`<button type="button" class="btn ghost" data-save-models="reset">Use the defaults</button>` : ""}
        <button type="button" class="btn primary" data-save-models="save">Save for this Profile</button>
      </div>`}
    </section>`;
}

/**
 * The form as this Profile's own sections: only what differs from the machine's settings is kept (null means "the
 * same as every Profile"). Parts of the saved file the form doesn't show (Council's quick check, Supervisor's kinds)
 * are kept as they were.
 */
function readModelsForm(root, models) {
  const value = (name) => root.querySelector(`[data-models-form] [name="${name}"]`)?.value?.trim() ?? "";
  const ownCouncil = models.own?.council ?? {};
  const ownSupervisor = models.own?.supervisor ?? {};
  let council = null;
  if (models.council.effective && models.council.source !== "project") {
    const members = models.council.effective.members.map((member) => ({ id: member.id, provider: value(`member-provider-${member.id}`), model: value(`member-model-${member.id}`) }));
    const machine = models.council.machine?.members ?? [];
    const differs = members.some((member) => { const base = machine.find((item) => item.id === member.id); return !base || base.provider !== member.provider || base.model !== member.model; });
    const rest = ownCouncil.triage !== undefined ? { triage: ownCouncil.triage } : {};
    council = differs ? { members, ...rest } : Object.keys(rest).length ? rest : null;
  } else if (models.own?.council !== undefined) council = models.own.council;
  let supervisor = null;
  if (models.supervisor.effective && models.supervisor.source !== "project") {
    const provider = value("supervisor-provider");
    const model = value("supervisor-model");
    const machine = models.supervisor.machine;
    const kinds = ownSupervisor.kinds !== undefined && provider === (ownSupervisor.provider ?? machine?.provider) ? { kinds: ownSupervisor.kinds } : {};
    const differs = !machine || machine.provider !== provider || machine.model !== model;
    supervisor = differs ? { provider, model, ...kinds } : Object.keys(kinds).length ? kinds : null;
  } else if (models.own?.supervisor !== undefined) supervisor = models.own.supervisor;
  return { council, supervisor };
}
