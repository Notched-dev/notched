import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Builds the Windows installer from a release folder with Inno Setup.
 *
 * Inno Setup is pinned to 6.7.3: the script uses `ArchitecturesAllowed=x64compatible` (6.3+) and the pinned compiler is
 * the one it is checked against. It was 6.4.3 until 2026-12-02, when it moved to 6.7.3 because winget no longer
 * offers 6.4.3 and 6.4.3 had never actually compiled it. A different 6.x is refused rather than trusted.
 *
 *   node scripts/release/installer/build-installer.mjs [--release <folder>] [--out <folder>] [--allow-uncommitted]
 *
 * Exit codes: 0 installer built; 1 a real failure; 2 Inno Setup is not installed here (nothing was compiled, which the
 * docs state plainly). The compiler is not downloaded: building software is not allowed to reach the network.
 */
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const PINNED_VERSION = "6.7.3";
const arguments_ = process.argv.slice(2);
const option = (name) => {
  const index = arguments_.indexOf(name);
  return index >= 0 ? arguments_[index + 1] : undefined;
};

const release = resolve(option("--release") ?? join(root, "release"));
const output = resolve(option("--out") ?? join(root, "dist", "installer"));

if (!existsSync(join(release, "release.json"))) {
  process.stderr.write(`${release} is not a release folder (no release.json). Build one with: node scripts/release/build.mjs\n`);
  process.exit(1);
}
// An installer is something to hand out, so it is built only from a release of a clean checkout unless told otherwise.
const manifest = JSON.parse(await readFile(join(release, "release.json"), "utf8"));
const source = manifest.source;
// A Desktop app copied into the release (--desktop copy) was packaged earlier, from a folder git does not track.
const copiedDesktop = manifest.desktop?.included === true && manifest.desktop.packaged !== "by this build";
if ((source?.uncommittedChanges !== false || copiedDesktop) && !arguments_.includes("--allow-uncommitted")) {
  const what = !source
    ? "says nothing about its source (built before 2026-12-02)"
    : source.changedDuringBuild
      ? "was built while the checkout changed (a commit or an edit during the build)"
      : source.uncommittedChanges
        ? `was built from commit ${String(source.commit).slice(0, 12)} plus uncommitted changes`
        : source.uncommittedChanges === null
          ? "was built from a folder git could not describe"
          : "has a Desktop app copied from an earlier packaging run, whose source is unknown (--desktop copy)";
  process.stderr.write(`${release} ${what}. Rebuild the release from a clean checkout with --desktop build, or pass --allow-uncommitted for a local test installer.\n`);
  process.exit(1);
}
// The installer packages the folder as it is now, so it must still be the release that release.json describes: every
// hashed file present and unchanged, the command and hook among them.
const artifacts = Array.isArray(manifest.artifacts) ? manifest.artifacts : [];
const required = [manifest.layout?.cli, manifest.layout?.hook].filter(Boolean);
const problems = [];
if (artifacts.length === 0) problems.push("release.json lists no hashed files");
for (const path of required) if (!artifacts.some((item) => item.path === path)) problems.push(`release.json does not list ${path}`);
for (const item of artifacts) {
  const file = join(release, item.path ?? "");
  if (typeof item.path !== "string" || !existsSync(file)) problems.push(`${item.path} is missing`);
  else if (`sha256:${createHash("sha256").update(await readFile(file)).digest("hex")}` !== item.sha256) problems.push(`${item.path} changed since the release was built`);
}
if (problems.length > 0) {
  process.stderr.write(`${release} is not the release its release.json describes: ${problems.slice(0, 5).join("; ")}${problems.length > 5 ? `; and ${problems.length - 5} more` : ""}. Rebuild it with: node scripts/release/build.mjs\n`);
  process.exit(1);
}
const version = (await readFile(join(release, "VERSION"), "utf8")).trim();
if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) {
  process.stderr.write(`${join(release, "VERSION")} does not hold a version this installer can stamp ('${version}').\n`);
  process.exit(1);
}

const compiler = findCompiler();
if (!compiler) {
  process.stderr.write([
    `Inno Setup ${PINNED_VERSION} (ISCC.exe) is not installed here, so no installer was compiled.`,
    "This machine was only checked for the tool; nothing was downloaded or installed.",
    `Install Inno Setup ${PINNED_VERSION} from https://jrsoftware.org/isdl.php, then run this command again.`,
    "Compiling by hand: iscc /DAppVersion=<version> /DAppSource=<release> scripts/release/installer/notched.iss",
    "",
  ].join("\n"));
  process.exit(2);
}
const found = compilerVersion(compiler);
if (found !== PINNED_VERSION) {
  process.stderr.write(`Inno Setup at ${compiler} is ${found ?? "a version it would not report"}, not the pinned ${PINNED_VERSION}. Refusing to build with an untested compiler.\n`);
  process.exit(1);
}

const result = spawnSync(compiler, [
  `/DAppVersion=${version}`,
  `/DAppSource=${release}`,
  `/O${output}`,
  join(root, "scripts", "release", "installer", "notched.iss"),
], { stdio: "inherit", cwd: join(root, "scripts", "release", "installer") });
if (result.status !== 0) process.exit(result.status ?? 1);

const expected = join(output, `Notched-Setup-${version}.exe`);
if (!existsSync(expected)) {
  process.stderr.write(`ISCC finished but ${expected} is not there; check its output above.\n`);
  process.exit(1);
}
process.stdout.write(`\n[installer] ${expected}\n[installer] Per user, no administrator rights. It does not run \`notched install\`.\n`);

/**
 * The compiler's own version, from its preprocessor's built-in `Ver`. Its banner says only "Inno Setup 6" and its
 * files carry no version resource (6.7.3 reports 0.0.0.0), so compiling a tiny script with output disabled is the
 * one answer that comes from the compiler itself.
 */
function compilerVersion(iscc) {
  const folder = mkdtempSync(join(tmpdir(), "notched-iscc-"));
  try {
    const script = join(folder, "version.iss");
    writeFileSync(script, [
      '#pragma message "NOTCHED-ISCC-VERSION " + Str(Ver >> 24) + "." + Str((Ver >> 16) & 0xFF) + "." + Str((Ver >> 8) & 0xFF)',
      "[Setup]",
      "AppName=version",
      "AppVersion=1",
      "DefaultDirName={tmp}\\version",
      "",
    ].join("\r\n"));
    const probe = spawnSync(iscc, ["/O-", script], { encoding: "utf8" });
    return /NOTCHED-ISCC-VERSION (\d+\.\d+\.\d+)/.exec(`${probe.stdout ?? ""}${probe.stderr ?? ""}`)?.[1];
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** ISCC from an explicit variable, the PATH, or the default per-user / machine install folders. */
function findCompiler() {
  const candidates = [process.env.INNO_SETUP_ISCC, ...onPath("iscc"), process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "Programs", "Inno Setup 6", "ISCC.exe"), process.env["ProgramFiles(x86)"] && join(process.env["ProgramFiles(x86)"], "Inno Setup 6", "ISCC.exe"), process.env.ProgramFiles && join(process.env.ProgramFiles, "Inno Setup 6", "ISCC.exe")];
  return candidates.find((candidate) => candidate && existsSync(candidate));
}

function onPath(name) {
  const extensions = (process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";").filter(Boolean);
  return (process.env.PATH ?? "").split(";").filter(Boolean).flatMap((folder) => [join(folder, name), ...extensions.map((extension) => join(folder, `${name}${extension.toLowerCase()}`))]);
}
