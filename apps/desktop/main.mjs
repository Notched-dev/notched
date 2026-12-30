// Electron main process for the Notched Desktop prototype.
// The renderer is a sandboxed, Node-free browser view of the local loopback server; all Core semantics stay in
// the bundled server module. No preload and no IPC surface are exposed to the page.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, dialog, session } from "electron";

const WINDOW_TITLE = "Notched";
// The Notched mark (assets/icon.png, drawn by scripts/release/icons/make-icons.py) for the window and taskbar.
const WINDOW_ICON = join(dirname(fileURLToPath(import.meta.url)), "assets", "icon.png");

let mainWindow = null;
let serverHandle = null;
let quitting = false;

/** Only the app's own loopback origin may be navigated to, fetched, or opened. */
function isAppUrl(url, origin) {
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}

/** Denies navigation away from the app origin and blocks non-loopback subresources at the session layer. */
function hardenBrowser(origin) {
  const ses = session.defaultSession;
  // One permission: the page may put a picture on the clipboard when the user clicks Copy. It can never read it.
  const mayCopy = (permission, url) => permission === "clipboard-sanitized-write" && isAppUrl(url, origin);
  ses.setPermissionRequestHandler((_webContents, permission, callback, details) => callback(mayCopy(permission, details?.requestingUrl)));
  if (typeof ses.setPermissionCheckHandler === "function") {
    ses.setPermissionCheckHandler((_webContents, permission, requestingOrigin) => mayCopy(permission, requestingOrigin));
  }
  // One download: the picture the page made itself (a blob of its own origin). Electron asks the user where to save it.
  ses.on("will-download", (event, item) => {
    const picture = item.getURL().startsWith("blob:") && isAppUrl(item.getURL(), origin) && item.getMimeType() === "image/png";
    if (!picture) event.preventDefault();
  });
  ses.webRequest.onBeforeRequest({ urls: ["*://*/*"] }, (details, callback) => {
    callback({ cancel: !isAppUrl(details.url, origin) });
  });
}

// Capture mode, for agents (`pnpm -s inspect screen`): a separate, never-shown instance that opens the given routes,
// saves each as a PNG plus its visible text and console errors, and quits. Off unless NOTCHED_DESKTOP_CAPTURE names a
// folder. It only navigates between the app's own pages (it never clicks), keeps every hardening below, and uses its
// own profile folder so it neither collides with nor touches an open Notched Desktop.
const CAPTURE_DIR = process.env.NOTCHED_DESKTOP_CAPTURE || "";
const CAPTURE_ROUTES = (process.env.NOTCHED_DESKTOP_CAPTURE_ROUTES || "#/overview")
  .split(",")
  .map((route) => route.trim())
  .filter((route) => /^#\/[A-Za-z0-9._~%/?=&-]*$/.test(route));

async function capture(window) {
  const consoleLines = [];
  window.webContents.on("console-message", (event) => {
    const text = event.message;
    const severity = event.level;
    if (severity === "error" || severity === "warning") consoleLines.push({ level: severity, message: String(text).slice(0, 500) });
  });
  await new Promise((resolve) => window.webContents.once("did-finish-load", resolve));
  const screens = [];
  for (const [index, route] of CAPTURE_ROUTES.entries()) {
    const before = consoleLines.length;
    const started = Date.now();
    // Wait for the screen to finish loading: the view has content and no loading placeholder, then let it settle.
    await window.webContents.executeJavaScript(`new Promise((done) => {
      const view = document.getElementById("view");
      const before = view.firstElementChild;
      const moving = location.hash !== ${JSON.stringify(route)};
      location.hash = ${JSON.stringify(route)};
      const deadline = Date.now() + 20000;
      // Ready once the new page has replaced the old one, has content, and nothing on it is still loading.
      const ready = () => (!moving || view.firstElementChild !== before) && view.textContent.trim() && !view.querySelector(".skeleton, .loading, [aria-busy='true']");
      const tick = () => (ready() || Date.now() > deadline) ? setTimeout(done, 300) : setTimeout(tick, 50);
      setTimeout(tick, 50);
    })`);
    const name = String(index + 1).padStart(2, "0") + "-" + (route.replace(/^#\//, "").replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 60) || "overview");
    // A never-shown window paints lazily: wait for two frames, and take the second capture (the first can be stale).
    await window.webContents.executeJavaScript("new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))");
    await window.webContents.capturePage();
    await new Promise((resolve) => setTimeout(resolve, 150));
    const image = await window.webContents.capturePage();
    writeFileSync(join(CAPTURE_DIR, `${name}.png`), image.toPNG());
    const page = await window.webContents.executeJavaScript(`({ title: document.querySelector("#view h1")?.textContent?.trim() ?? document.title, text: document.getElementById("view")?.innerText ?? "", hash: location.hash, overflowX: document.documentElement.scrollWidth > window.innerWidth })`);
    writeFileSync(join(CAPTURE_DIR, `${name}.txt`), page.text);
    screens.push({ route, shownHash: page.hash, title: page.title, image: `${name}.png`, textFile: `${name}.txt`, msToCapture: Date.now() - started, overflowX: page.overflowX, console: consoleLines.slice(before) });
  }
  writeFileSync(join(CAPTURE_DIR, "capture.json"), JSON.stringify({ size: window.getContentSize(), routesAsked: process.env.NOTCHED_DESKTOP_CAPTURE_ROUTES ?? null, screens }, null, 2));
}

function createWindow(origin) {
  const window = new BrowserWindow({
    title: WINDOW_TITLE,
    width: 1520,
    height: 1000,
    minWidth: 1080,
    minHeight: 720,
    backgroundColor: "#0f1b30",
    ...(existsSync(WINDOW_ICON) ? { icon: WINDOW_ICON } : {}),
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      // Safe defaults: the renderer gets no Node.js, no IPC bridge, and Chromium's sandbox.
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      spellcheck: false,
      devTools: !app.isPackaged,
      // A capture window is never shown; keep it painting and its timers running anyway.
      ...(CAPTURE_DIR ? { backgroundThrottling: false } : {}),
    },
  });

  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event, url) => {
    if (!isAppUrl(url, origin)) event.preventDefault();
  });
  window.webContents.on("will-redirect", (event, url) => {
    if (!isAppUrl(url, origin)) event.preventDefault();
  });
  window.webContents.on("will-attach-webview", (event) => event.preventDefault());
  window.webContents.on("did-fail-load", (_event, code, description) => {
    process.stderr.write(`[desktop] renderer failed to load (${code}): ${description}\n`);
  });

  if (!CAPTURE_DIR) window.once("ready-to-show", () => window.show());
  window.on("closed", () => {
    mainWindow = null;
  });
  window.loadURL(`${origin}/`).catch((error) => {
    process.stderr.write(`[desktop] loadURL failed: ${error?.message ?? error}\n`);
  });
  return window;
}

if (CAPTURE_DIR) {
  mkdirSync(CAPTURE_DIR, { recursive: true });
  // Its own profile folder: no shared lock, cache or storage with the Notched Desktop the user has open.
  app.setPath("userData", join(CAPTURE_DIR, ".electron-profile"));
}

if (!CAPTURE_DIR && !app.requestSingleInstanceLock()) {
  // A second instance would start its own loopback server and its own copy of the mock run state. Keep one
  // window instead of two cockpits that cannot see each other.
  app.quit();
} else {
  app.enableSandbox();

  app.on("second-instance", () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  app.whenReady()
    .then(async () => {
      // Port 0 lets the OS pick a free loopback port, so a development server on 4173 cannot block the app.
      const { startNotchedServer } = await import("./dist/server.mjs");
      serverHandle = await startNotchedServer({
        port: 0,
        // After the browser sign-in, bring Notched back in front, on the Account screen, so the person sees the result.
        onSignInFinished: () => {
          if (!mainWindow || mainWindow.isDestroyed()) return;
          if (mainWindow.isMinimized()) mainWindow.restore();
          mainWindow.show();
          // Windows does not let a background app take focus; briefly on top brings it forward anyway.
          mainWindow.setAlwaysOnTop(true);
          mainWindow.focus();
          mainWindow.moveTop();
          setTimeout(() => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setAlwaysOnTop(false); }, 300);
        },
      });
      hardenBrowser(serverHandle.origin);
      mainWindow = createWindow(serverHandle.origin);
      if (CAPTURE_DIR) {
        await capture(mainWindow).catch((error) => {
          writeFileSync(join(CAPTURE_DIR, "capture-error.txt"), String(error?.stack ?? error));
          process.exitCode = 1;
        });
        // The page may hold connections open, so do not wait on a graceful close for long: this window was never shown.
        mainWindow.destroy();
        await Promise.race([serverHandle.close().catch(() => {}), new Promise((resolve) => setTimeout(resolve, 2000))]);
        serverHandle = null;
        app.exit(process.exitCode ?? 0);
      }
    })
    .catch((error) => {
      process.stderr.write(`[desktop] startup failed: ${error?.stack ?? error}\n`);
      dialog.showErrorBox("Notched Desktop failed to start", String(error?.message ?? error));
      app.quit();
    });

  app.on("activate", () => {
    if (mainWindow === null && serverHandle) mainWindow = createWindow(serverHandle.origin);
  });

  app.on("window-all-closed", () => {
    app.quit();
  });

  // Close the loopback server cleanly before the process exits so no listener is orphaned.
  app.on("will-quit", (event) => {
    if (quitting || !serverHandle) return;
    event.preventDefault();
    quitting = true;
    serverHandle
      .close()
      .catch(() => {})
      .finally(() => {
        serverHandle = null;
        app.quit();
      });
  });
}
