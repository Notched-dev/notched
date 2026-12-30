// Notched Desktop: navigation and routing. Each screen is a module in ./views/ that exports
//   render(root, ctx)  — fill `root` and attach listeners to it; it is replaced on the next route change.
// ctx = { route, params, query, navigate(hash), rerender() }. Routes are hashes such as #/library or
// #/profile/core/1.0/strict, so the Electron window and the dev server behave the same.

import { errorNote, html, ICONS, loading, raw, toString } from "./lib/ui.js";
import { refreshPower } from "./lib/power.js";

const NAV = [
  { id: "overview", label: "Overview" },
  { id: "library", label: "Library" },
  { id: "runs", label: "Runs" },
  { id: "connections", label: "Connections" },
  { id: "account", label: "Account" },
  { id: "settings", label: "Settings" },
];

/** Route name -> [module, nav item it belongs to]. */
const ROUTES = {
  overview: ["./views/overview.js", "overview"],
  notes: ["./views/notes.js", "overview"],
  library: ["./views/library.js", "library"],
  profile: ["./views/profile.js", "library"],
  // Older links: an edition page is the Profile's page at that level; Compare became the Profile page's level table.
  edition: ["./views/profile.js", "library"],
  compare: ["./views/library.js", "library"],
  runs: ["./views/runs.js", "runs"],
  run: ["./views/runs.js", "runs"],
  // Older links (Receipts and Activity were merged into Runs).
  receipts: ["./views/runs.js", "runs"],
  receipt: ["./views/runs.js", "runs"],
  activity: ["./views/runs.js", "runs"],
  connections: ["./views/connections.js", "connections"],
  account: ["./views/account.js", "account"],
  settings: ["./views/settings.js", "settings"],
};

const DEFAULT_ROUTE = "overview";
const nav = document.getElementById("nav");
const view = document.getElementById("view");
let generation = 0;
/** The page last shown, so moving within it (another level of the same Profile) is not a new page. */
let shownPage = "";

/** One Profile's page is one page whatever level is open: #/profile/<id>/<version>[/<level>]. */
function pageOf({ route, params }) {
  return route === "profile" ? `profile/${params[0] ?? ""}/${params[1] ?? ""}` : `${route}/${params.join("/")}`;
}

function parseHash() {
  const hash = location.hash.replace(/^#\/?/, "");
  const [path, queryString = ""] = hash.split("?");
  const parts = path.split("/").filter(Boolean).map((part) => decodeURIComponent(part));
  const route = ROUTES[parts[0]] ? parts[0] : DEFAULT_ROUTE;
  return { route, params: ROUTES[parts[0]] ? parts.slice(1) : [], query: new URLSearchParams(queryString) };
}

function renderNav(active) {
  // Icons are fixed SVG strings from ui.js, not data, so they are passed through raw().
  nav.innerHTML = toString(NAV.map((item) => html`
    <a href="#/${item.id}" ${item.id === active ? raw('aria-current="page"') : ""}>${raw(ICONS[item.id] ?? "")}<span>${item.label}</span></a>`));
}

// The same page again (a rerender after Use, Undo or a save, or another level of the same Profile) stays where the
// user was, and keeps showing until the new content is ready instead of flashing a loading placeholder.
async function show({ keepScroll = false } = {}) {
  const current = ++generation;
  const page = () => location.hash.split("?")[0];
  const here = page();
  const scrollY = window.scrollY;
  const { route, params, query } = parseHash();
  const samePage = keepScroll || pageOf({ route, params }) === shownPage;
  shownPage = pageOf({ route, params });
  const [modulePath, navId] = ROUTES[route];
  renderNav(navId);
  const root = document.createElement("div");
  if (!samePage) {
    root.innerHTML = toString(loading());
    view.replaceChildren(root);
  }
  const ctx = {
    route,
    params,
    query,
    navigate: (hash) => { location.hash = hash; },
    // Still allowed after a later rerender of the same page (an Undo in a toast outlives the render that made it).
    rerender: () => { if (page() === here) void show({ keepScroll: true }); },
    isCurrent: () => current === generation,
  };
  try {
    const module = await import(modulePath);
    if (current !== generation) return;
    await module.render(root, ctx);
  } catch (error) {
    if (current !== generation) return;
    root.innerHTML = toString(errorNote(error));
  }
  if (current !== generation) return;
  if (samePage) view.replaceChildren(root);
  window.scrollTo(0, samePage ? scrollY : 0);
}

// Going to another page cancels any open dialog (every dialog treats a click on its backdrop as Cancel), so a fix link
// followed from one never leaves the old question behind the new one.
window.addEventListener("hashchange", () => {
  for (const backdrop of document.querySelectorAll(".dialog-backdrop")) backdrop.click();
  void show();
});
if (!location.hash) history.replaceState(null, "", `#/${DEFAULT_ROUTE}`);
void refreshPower();
void show();
