// Library: every Profile on this machine, searchable and filterable, as a grid of cards. Looking and using are two
// different clicks: the card opens the Profile's page; a strictness level's Use button makes it the default for every
// project at once, with Undo. There is no compare page: a Profile's page shows its levels side by side.

import { choiceKey, claudeCodeCheck, editionKey, editionTraits, findByKey, loadLibrary, orderedEditions, profileHref, publisherName, RUNS_WHERE, shortName, showToast, sourceWords, useEverywhere, words } from "../lib/editions.js";
import { fixButtons, sourceTag } from "../lib/modelSource.js";
import { confirmDialog, empty, errorNote, html, pageHead, toString } from "../lib/ui.js";
import { post } from "../lib/api.js";

const STRICTNESS = [
  { id: "guides", label: "Guides the agent" },
  { id: "stops", label: "Can stop the agent" },
  { id: "plan", label: "Holds it to a plan" },
  { id: "reviews", label: "Reviews its claims" },
];
const NEEDS = [
  { id: "no-key", label: "Works without a model key" },
  { id: "key", label: "Uses a model key" },
  { id: "checks", label: "Runs your checks" },
];
const FILTER_KEYS = ["q", "use", "sector", "publisher", "source", "strict", "needs", "where"];

export async function render(root, ctx) {
  const library = await loadLibrary();
  if (!ctx.isCurrent()) return;
  const filters = Object.fromEntries(FILTER_KEYS.map((key) => [key, ctx.query.get(key) ?? ""]));
  const state = { library, filters };
  draw(root, state);

  const syncHash = () => {
    const params = new URLSearchParams();
    for (const key of FILTER_KEYS) if (state.filters[key]) params.set(key, state.filters[key]);
    const query = params.toString();
    history.replaceState(null, "", `#/library${query ? `?${query}` : ""}`);
  };
  const refreshResults = () => {
    root.querySelector("[data-results]").innerHTML = toString(results(state));
    root.querySelector("[data-count]").textContent = countText(state);
    root.querySelector("[data-clear]").hidden = !hasFilters(state.filters);
  };

  root.addEventListener("input", (event) => {
    if (!event.target.matches("[data-search]")) return;
    state.filters.q = event.target.value.trim();
    syncHash();
    refreshResults();
  });
  root.addEventListener("change", async (event) => {
    if (event.target.matches("[data-file]")) {
      const file = event.target.files?.[0];
      event.target.value = "";
      if (file) await installFromFile(root, ctx, file);
      return;
    }
    const key = event.target.dataset.filter;
    if (!key) return;
    state.filters[key] = event.target.value;
    syncHash();
    refreshResults();
  });
  root.addEventListener("click", async (event) => {
    if (event.target.closest("[data-add-file]")) {
      root.querySelector("[data-file]").click();
      return;
    }
    const uninstall = event.target.closest("[data-uninstall]");
    if (uninstall) {
      event.preventDefault();
      const [profileId, version] = uninstall.dataset.uninstall.split("|");
      await removeInstalled(root, ctx, profileId, version);
      return;
    }
    const use = event.target.closest("[data-use-now]");
    if (use) {
      event.preventDefault();
      const found = findById(state.library, use.dataset.useNow);
      if (!found) return;
      const [entry, intensity] = found;
      use.disabled = true;
      try {
        const { undo } = await useEverywhere({ entry, intensity, previous: state.library.choice });
        showToast(`Now using ${shortName(entry, intensity)} for every project.${ownChoiceNote(state.library)}`, { undo, onUndone: () => ctx.rerender() });
        ctx.rerender();
      } catch (error) {
        use.disabled = false;
        flash(root, error.message);
      }
      return;
    }
    if (event.target.closest("[data-clear]")) {
      for (const key of FILTER_KEYS) state.filters[key] = "";
      syncHash();
      draw(root, state);
      return;
    }
    // A click anywhere else on a card opens the Profile's page; links and buttons inside keep their own behaviour.
    const card = event.target.closest("[data-card-href]");
    if (card && !event.target.closest("a, button, select, input")) ctx.navigate(card.dataset.cardHref);
  });
  root.addEventListener("keydown", (event) => {
    const card = event.target.closest?.("[data-card-href]");
    if (card && event.target === card && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      ctx.navigate(card.dataset.cardHref);
    }
  });
}

/** Projects that keep their own choice when the default changes, in a few words (or nothing). */
function ownChoiceNote(library) {
  const own = (library.projects ?? []).filter((project) => project.choice?.state === "ok" && project.choice.source !== "machine-default" && project.exists !== false);
  return own.length ? ` ${own.length === 1 ? `${own[0].name} keeps its own choice.` : `${own.length} projects keep their own choice.`}` : "";
}

// ------------------------------------------------------------------ drawing

function draw(root, state) {
  const { library } = state;
  root.innerHTML = toString(html`
    ${pageHead({
      title: "Library",
      lead: "Profiles for different kinds of work. Open one to see how it works and change its settings; Use switches to it at once.",
      actions: html`<button type="button" class="btn" data-add-file>Add a Profile from a file</button><input type="file" accept=".json,application/json" data-file hidden>`,
    })}
    ${inUseLine(library)}
    <div data-flash></div>
    ${toolbar(state)}
    <div class="lib-count-row"><span class="muted small" data-count>${countText(state)}</span></div>
    <div data-results>${results(state)}</div>
    ${(library.invalid ?? []).length ? html`<div class="note warn section"><span><strong>${library.invalid.length} installed package(s) could not be read</strong> and are not shown.</span></div>` : ""}`);
}

function inUseLine(library) {
  const choice = library.choice;
  if (!choice || choice.state === "none") return html`<p class="lib-in-use muted">No Profile in use yet: Notched runs only its basic checks until you pick one.</p>`;
  if (choice.state !== "ok") return html`<p class="lib-in-use"><span class="pill unknown">Can't read the choice</span> ${(choice.errors ?? []).join(" ")}</p>`;
  const found = findById(library, choiceKey(choice));
  const name = found ? shortName(found[0], found[1]) : choice.editionName;
  const others = (library.projects ?? []).filter((project) => project.choice?.state === "ok" && project.choice.source !== "machine-default" && project.exists !== false);
  return html`
    <p class="lib-in-use">
      <span class="muted">${choice.source === "machine-default" ? "In use everywhere:" : "In use here:"}</span>
      ${found ? html`<a href="${profileHref(found[0], found[1])}">${name}</a>` : html`<strong>${name}</strong>`}
      <span class="muted">· ${sourceWords(choice.source)}</span>
      ${others.length ? html`<span class="muted">· ${others.map((project) => `${project.name} uses ${shortChoiceName(library, project.choice)}`).join(" · ")}</span>` : ""}
    </p>
    ${modelsLine(library)}`;
}

/** Where every Profile's models run on this machine, with a way to change it and to fix what is missing. */
function modelsLine(library) {
  const machine = library.modelSources?.machine;
  if (!machine || machine.source === "none") return "";
  return html`
    <p class="lib-in-use">
      <span class="muted">Models run on:</span> ${sourceTag(machine.source)} <span class="small">${machine.label}</span>
      <a class="small" href="#/settings">Change in Settings</a>
    </p>
    ${fixButtons(machine.fixes)}`;
}

/** Where one Profile's models run: its own choice, else where every Profile's do. */
function profileSource(library, entry) {
  const sources = library.modelSources;
  if (!sources || !(entry.executionModes ?? ["local"]).includes("local")) return undefined;
  return sources.profiles?.[entry.profileId] ?? sources.machine?.source;
}

function shortChoiceName(library, choice) {
  const found = findById(library, choiceKey(choice));
  return found ? shortName(found[0], found[1]) : choice.editionName;
}

function toolbar(state) {
  const { library, filters } = state;
  const entries = library.entries ?? [];
  const options = (values, labeler = words) => [...new Set(values)].filter(Boolean).sort().map((value) => ({ id: value, label: labeler(value) }));
  const select = (key, label, list) => html`
    <label class="lib-filter">
      <span class="sr-only">${label}</span>
      <select class="input" data-filter="${key}">
        <option value="">${label}</option>
        ${list.map((item) => html`<option value="${item.id}" ${filters[key] === item.id ? "selected" : ""} ${item.disabled ? "disabled" : ""}>${item.label}</option>`)}
      </select>
    </label>`;
  return html`
    <div class="lib-toolbar card">
      <div class="lib-search">
        <label class="sr-only" for="lib-search">Search Profiles</label>
        <input id="lib-search" class="input" type="search" placeholder="Search by name, use, publisher, or tag" value="${filters.q}" data-search autocomplete="off">
      </div>
      <div class="lib-filters">
        ${select("use", "Any use", options(entries.flatMap((entry) => entry.useCases ?? [])))}
        ${select("sector", "Any kind of project", options(entries.map((entry) => entry.sector)))}
        ${select("strict", "Any strictness", STRICTNESS)}
        ${select("needs", "Any needs", NEEDS)}
        ${select("publisher", "Any publisher", options(entries.map((entry) => entry.publisherId ?? ""), publisherName))}
        ${select("source", "Any source", [{ id: "built-in", label: "Built in" }, { id: "installed", label: "Installed" }, { id: "store", label: "Store (coming later)", disabled: true }])}
        ${select("where", "Runs anywhere", [{ id: "claude-code", label: "Runs in Claude Code now" }, ...Object.entries(RUNS_WHERE).map(([id, label]) => ({ id, label }))])}
        <button type="button" class="btn ghost small" data-clear ${hasFilters(filters) ? "" : "hidden"}>Clear filters</button>
      </div>
    </div>`;
}

function results(state) {
  const matches = filtered(state);
  const total = (state.library.entries ?? []).filter((entry) => isShown(state.library, entry)).length;
  if (total === 0) return html`<div class="card">${empty("No Profiles yet", "The built-in library could not be read.")}</div>`;
  const hook = state.library.claudeCode;
  return html`
    ${hook && hook.state !== "ok" ? html`<div class="card card-pad lib-hook-note">${hook.message}</div>` : ""}
    <div class="lib-grid">
      ${matches.length === 0
        ? html`<div class="card lib-none">${empty("No Profiles match", state.filters.where === "claude-code" && hook && hook.state !== "ok" ? `Notched can't tell which Profiles run in Claude Code right now: ${hook.message}` : "Try fewer filters or another search word.")}</div>`
        : newestFirst(matches).map((entry) => card(state, entry))}
      <div class="card lib-card lib-build">
        <div class="lib-card-title">Build your own</div>
        <p class="lib-summary">Coming later: design a Profile from blocks, or write it as code. Published Profiles can't be edited or copied.</p>
      </div>
    </div>`;
}

function card(state, entry) {
  const { library } = state;
  const levels = orderedEditions(entry);
  const inUseId = library.choice?.state === "ok" ? choiceKey(library.choice) : undefined;
  const projectIds = new Set((library.projects ?? []).filter((project) => project.choice?.state === "ok" && project.choice.source !== "machine-default").map((project) => choiceKey(project.choice)));
  const key = (intensity) => editionKey(entry, intensity);
  const useCases = entry.useCases ?? [];
  const newer = newestVersion(library.entries ?? [], entry);
  return html`
    <article class="card lib-card ${newer || entry.retired ? "is-older" : ""} ${levels.some((intensity) => key(intensity) === inUseId) ? "is-in-use" : ""}" tabindex="0" data-card-href="${profileHref(entry)}" aria-label="${entry.displayName}">
      <div class="lib-card-top">
        <a class="lib-card-title" href="${profileHref(entry)}">${entry.displayName}</a>
        <span class="muted small">${publisherName(entry.publisherId)} · ${entry.version}${entry.source === "installed" ? " · installed" : ""}${entry.retired ? " · retired" : ""}</span>
      </div>
      ${entry.retired
        ? html`<p class="lib-older small">Retired: no longer offered, and shown only while something uses it. Projects that chose it keep it until you change their choice.</p>`
        : newer ? html`<p class="lib-older small">Older version. ${newer.version} is in the library; projects that chose ${entry.version} keep it until you change their choice.</p>` : ""}
      <p class="lib-summary">${entry.summary ?? firstSentence(entry.description) ?? ""}</p>
      <div class="lib-uses">
        ${useCases.map((use) => html`<span class="tag accent">${words(use)}</span>`)}
        ${entry.sector && entry.sector !== "general" ? html`<span class="tag">${words(entry.sector)} projects</span>` : ""}
        ${(entry.executionModes ?? ["local"]).includes("local") ? "" : html`<span class="tag">Not on this machine yet</span>`}
        ${sourceTag(profileSource(library, entry))}
      </div>
      <div class="lib-levels" aria-label="Strictness">
        ${levels.map((intensity) => {
          const check = claudeCodeCheck(library, entry, intensity);
          const blocked = check && !check.runs;
          const inUse = key(intensity) === inUseId;
          return html`
          <div class="lib-level ${inUse ? "in-use" : ""} ${blocked ? "cannot-run" : ""}">
            <a class="lib-level-name" href="${profileHref(entry, intensity)}">${intensity.label}</a>
            ${projectIds.has(key(intensity)) && !inUse ? html`<span class="ed-mark soft">In a project</span>` : ""}
            ${inUse
              ? html`<span class="ed-mark">In use</span>`
              : blocked
                ? html`<span class="ed-mark fail" title="${check.reason}">Can't run in Claude Code</span>`
                : html`<button type="button" class="btn small" data-use-now="${key(intensity)}" aria-label="Use ${shortName(entry, intensity)} for every project">Use</button>`}
          </div>`;
        })}
      </div>
      ${entry.source === "installed" ? html`<div class="lib-card-foot"><button type="button" class="btn small ghost" data-uninstall="${entry.profileId}|${entry.version}">Remove</button></div>` : ""}
    </article>`;
}

/** A newer version of the same Profile in the library, or undefined when this is the newest. */
function newestVersion(entries, entry) {
  const parts = (version) => version.split(".").map(Number);
  const newer = (a, b) => parts(a)[0] - parts(b)[0] || parts(a)[1] - parts(b)[1];
  const latest = entries.filter((item) => item.profileId === entry.profileId).sort((a, b) => newer(b.version, a.version))[0];
  return latest && newer(latest.version, entry.version) > 0 ? latest : undefined;
}

/** Newest version first among cards of the same Profile; other order unchanged. */
function newestFirst(entries) {
  const parts = (version) => version.split(".").map(Number);
  const groups = new Map();
  for (const entry of entries) groups.set(entry.profileId, [...(groups.get(entry.profileId) ?? []), entry]);
  return [...groups.values()].flatMap((group) => group.sort((a, b) => parts(b.version)[0] - parts(a.version)[0] || parts(b.version)[1] - parts(a.version)[1]));
}

// ------------------------------------------------------------------ filtering

/** A retired built-in version (kept so old choices and receipts resolve) shows only while something uses it. */
function isShown(library, entry) {
  if (!entry.retired) return true;
  const chosen = new Set([library.choice, ...(library.projects ?? []).map((project) => project.choice)].filter((choice) => choice?.state === "ok").map(choiceKey));
  return (entry.intensities ?? []).some((intensity) => chosen.has(editionKey(entry, intensity)));
}

function filtered(state) {
  const { filters } = state;
  const query = filters.q.toLowerCase();
  return (state.library.entries ?? []).filter((entry) => isShown(state.library, entry)).filter((entry) => {
    const useCases = entry.useCases ?? [];
    if (query) {
      const haystack = [entry.displayName, entry.summary, entry.description, publisherName(entry.publisherId), entry.publisherId, entry.sector, ...useCases, ...useCases.map(words), ...(entry.tags ?? [])]
        .filter(Boolean).join(" ").toLowerCase();
      if (!query.split(/\s+/).every((term) => haystack.includes(term))) return false;
    }
    if (filters.use && !useCases.includes(filters.use)) return false;
    if (filters.sector && entry.sector !== filters.sector) return false;
    if (filters.publisher && (entry.publisherId ?? "") !== filters.publisher) return false;
    if (filters.source && entry.source !== filters.source) return false;
    if (filters.where === "claude-code") {
      if (!entry.intensities.some((intensity) => claudeCodeCheck(state.library, entry, intensity)?.runs)) return false;
    } else if (filters.where && !(entry.executionModes ?? ["local"]).includes(filters.where)) return false;
    const traits = entry.intensities.map(editionTraits);
    if (filters.strict && !traits.some((set) => set.has(filters.strict))) return false;
    if (filters.needs === "no-key" && !traits.some((set) => !set.has("key"))) return false;
    if (filters.needs === "key" && !traits.some((set) => set.has("key"))) return false;
    if (filters.needs === "checks" && !traits.some((set) => set.has("checks"))) return false;
    return true;
  });
}

function hasFilters(filters) {
  return FILTER_KEYS.some((key) => filters[key]);
}

function countText(state) {
  const total = (state.library.entries ?? []).filter((entry) => isShown(state.library, entry)).length;
  const shown = filtered(state).length;
  return shown === total ? `${total} ${total === 1 ? "Profile" : "Profiles"}` : `${shown} of ${total} Profiles`;
}

function findById(library, key) {
  return findByKey(library, key);
}

function firstSentence(text) {
  const value = String(text ?? "");
  const match = value.match(/^.*?[.!?](\s|$)/);
  return match ? match[0].trim() : value || undefined;
}

function flash(root, message) {
  root.querySelector("[data-flash]").innerHTML = toString(html`<div class="note warn"><span>${message}</span></div>`);
}

// ------------------------------------------------------------------ installing and removing

const MAX_FILE_BYTES = 512 * 1024;

/** Reads a Profile file in the page, asks the server what installing it means, and installs only after a confirm. */
async function installFromFile(root, ctx, file) {
  const flashEl = root.querySelector("[data-flash]");
  flashEl.innerHTML = "";
  try {
    if (file.size > MAX_FILE_BYTES) throw new Error(`The file is larger than ${MAX_FILE_BYTES / 1024} KB.`);
    let value;
    try {
      value = JSON.parse(await file.text());
    } catch {
      throw new Error("The file is not valid JSON.");
    }
    const { token, preview } = await post("/api/library/install/preview", { package: value });
    const ok = await confirmDialog({
      title: `Add ${preview.name} ${preview.version}?`,
      lead: `Strictness levels: ${preview.editions.join(", ")}. It is saved on this machine only, and can be removed again.`,
      changes: [`Saved as ${preview.target}`, ...preview.warnings],
      confirmLabel: "Add to library",
    });
    if (!ok) return;
    await post("/api/library/install/apply", { token, confirm: true });
    ctx.rerender();
  } catch (error) {
    flashEl.innerHTML = toString(errorNote(error));
  }
}

async function removeInstalled(root, ctx, profileId, version) {
  const flashEl = root.querySelector("[data-flash]");
  flashEl.innerHTML = "";
  try {
    const { token, preview } = await post("/api/library/remove/preview", { profileId, version });
    const ok = await confirmDialog({
      title: `Remove ${profileId} ${version}?`,
      lead: "Where it is in use (as the default or for a project), runs fall back to the project's checks until you choose another Profile.",
      changes: [`Deletes ${preview.target}`],
      confirmLabel: "Remove",
      tone: "danger",
    });
    if (!ok) return;
    await post("/api/library/remove/apply", { token, confirm: true });
    ctx.rerender();
  } catch (error) {
    flashEl.innerHTML = toString(errorNote(error));
  }
}
