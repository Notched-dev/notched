#!/usr/bin/env node
// Writes dist/sandbox/notched-clean-machine.wsb: a Windows Sandbox configuration that runs clean-machine-test.ps1 in a
// fresh Windows against the built installer. The paths in a .wsb are absolute, so it is written per machine.
//
//   node scripts/release/sandbox/make-wsb.mjs [--node <folder>]
//   start dist\sandbox\notched-clean-machine.wsb
//
// Mapped into the sandbox: dist/installer (read-only), this folder (read-only), the host's Node folder (read-only,
// added to PATH only in the test's second phase), and dist/sandbox/results (writable, the only way results get out).
// Networking is off, so the test also shows that installing and running Notched needs no network.
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "..", "..", "..");
const args = process.argv.slice(2);
const nodeFlag = args.indexOf("--node");
const nodeDir = nodeFlag >= 0 ? resolve(args[nodeFlag + 1] ?? "") : dirname(process.execPath);

const installerDir = join(repo, "dist", "installer");
const installers = existsSync(installerDir) ? readdirSync(installerDir).filter((name) => /^Notched-Setup-.*\.exe$/.test(name)) : [];
if (installers.length === 0) {
  console.error(`No Notched-Setup-*.exe in ${installerDir}. Build it first: pnpm release:build, then pnpm release:installer.`);
  process.exit(2);
}
if (installers.length > 1) {
  console.error(`More than one installer in ${installerDir} (${installers.join(", ")}); the test would pick one at random. Leave only the one to test.`);
  process.exit(2);
}
if (!existsSync(join(nodeDir, "node.exe"))) {
  console.error(`No node.exe in ${nodeDir}. Pass --node <folder with node.exe>.`);
  process.exit(2);
}

const outDir = join(repo, "dist", "sandbox");
const results = join(outDir, "results");
rmSync(results, { recursive: true, force: true });
mkdirSync(results, { recursive: true });

const xml = (text) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const folder = (host, sandbox, readOnly) =>
  `    <MappedFolder>\n      <HostFolder>${xml(host)}</HostFolder>\n      <SandboxFolder>${xml(sandbox)}</SandboxFolder>\n      <ReadOnly>${readOnly}</ReadOnly>\n    </MappedFolder>`;
const wsb = `<Configuration>
  <Networking>Disable</Networking>
  <vGPU>Disable</vGPU>
  <ClipboardRedirection>Disable</ClipboardRedirection>
  <PrinterRedirection>Disable</PrinterRedirection>
  <MappedFolders>
${folder(installerDir, "C:\\notched-test\\installer", true)}
${folder(here, "C:\\notched-test\\scripts", true)}
${folder(nodeDir, "C:\\notched-test\\node", true)}
${folder(results, "C:\\notched-test\\results", false)}
  </MappedFolders>
  <LogonCommand>
    <Command>powershell.exe -NoProfile -ExecutionPolicy Bypass -File C:\\notched-test\\scripts\\clean-machine-test.ps1</Command>
  </LogonCommand>
</Configuration>
`;
const file = join(outDir, "notched-clean-machine.wsb");
writeFileSync(file, wsb);
console.log(`Wrote ${file}`);
console.log(`Installer: ${installers[0]}; Node: ${nodeDir}`);
console.log(`Start it with: start "${file}"  (results appear in ${results}; summary.txt when done)`);
