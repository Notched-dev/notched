// Packages the Desktop prototype as an unpacked Windows app directory with @electron/packager.
// Runtime files only: Electron main, the bundled server, public/, and the built-in Profile library.
import { packager } from "@electron/packager";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const desktopDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const staging = join(desktopDir, "build", "app");
const releaseDir = join(desktopDir, "release");

async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

const manifest = await readJson(join(desktopDir, "package.json"));
const electronManifest = await readJson(join(desktopDir, "node_modules", "electron", "package.json"));

await rm(staging, { recursive: true, force: true });
await mkdir(join(staging, "dist"), { recursive: true });
await cp(join(desktopDir, "public"), join(staging, "public"), { recursive: true });
// The built-in Profile library ships beside dist/ so the bundled server can list it without the workspace.
await cp(join(desktopDir, "..", "..", "packages", "profiles", "library"), join(staging, "library"), { recursive: true });
await cp(join(desktopDir, "dist", "server.mjs"), join(staging, "dist", "server.mjs"));
await cp(join(desktopDir, "main.mjs"), join(staging, "main.mjs"));
await cp(join(desktopDir, "assets"), join(staging, "assets"), { recursive: true });
await writeFile(
  join(staging, "package.json"),
  `${JSON.stringify({
    name: "notched-desktop",
    productName: "Notched Desktop",
    version: manifest.version,
    description: "Notched Desktop: the local control center for Notched.",
    author: "Notched",
    private: true,
    type: "module",
    main: "main.mjs",
  }, null, 2)}\n`,
);

const buildPaths = await packager({
  dir: staging,
  name: "Notched Desktop",
  platform: "win32",
  arch: "x64",
  out: releaseDir,
  overwrite: true,
  asar: false,
  prune: false,
  quiet: false,
  appVersion: manifest.version,
  buildVersion: manifest.version,
  electronVersion: electronManifest.version,
  // The exe's own icon (Explorer, Start menu, taskbar before the window opens).
  icon: join(desktopDir, "assets", "icon.ico"),
});

for (const path of buildPaths) {
  process.stdout.write(`[package] ${path}\n`);
  process.stdout.write(`[package] executable: ${join(path, "Notched Desktop.exe")}\n`);
}
