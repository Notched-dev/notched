// The version a plugin build carries. Claude Code keeps each installed plugin under its version and updates it only
// when the version changes, so two different builds must never share one: every build but a release gets its own.
//
// - A release (a clean checkout whose commit is tagged v<version>): the package version, such as 0.1.0.
// - Anything else: <version>-dev.<UTC minute>.<commit>, such as 0.1.0-dev.202612081530.f1e7e9b, so `/plugin update`
//   picks up every new build.
import { spawnSync } from "node:child_process";

export function pluginVersion({ base, commit, clean, tagged, now = new Date() }) {
  if (clean && tagged) return base;
  const minute = now.toISOString().replace(/[-:T]/g, "").slice(0, 12);
  return `${base}-dev.${minute}${commit ? `.${commit.slice(0, 7)}` : ""}`;
}

/** Reads the facts pluginVersion needs from git in `root`; outside git a build counts as not a release. */
export function pluginVersionFromGit(root, base, now = new Date()) {
  const git = (args) => spawnSync("git", args, { cwd: root, encoding: "utf8" });
  const head = git(["rev-parse", "HEAD"]);
  const status = git(["status", "--porcelain", "--untracked-files=normal"]);
  const tags = git(["tag", "--points-at", "HEAD"]);
  const commit = head.status === 0 ? head.stdout.trim() : undefined;
  const clean = status.status === 0 && status.stdout.trim() === "";
  const tagged = tags.status === 0 && tags.stdout.split(/\r?\n/).includes(`v${base}`);
  return pluginVersion({ base, commit, clean, tagged, now });
}
