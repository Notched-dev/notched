import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { protectedBashWrite } from "../src/bashWrites.js";

const OWN = ".notched/claude-code/reports/run-1.json";

test("shell writes to Notched's protected files are caught", () => {
  for (const command of [
    "echo '{}' > .claude/settings.local.json",
    "sed -i 's/main.ts/x/' .claude/settings.json",
    "rm -rf .notched",
    "cat x >> .notched/claude-code/runs/abc.json",
    "echo '{\"checks\":[]}' > notched.config.json",
    "cp other.json ~/.notched/notched.profile.json",
    "Set-Content -Path C:\\Users\\me\\.claude\\settings.json -Value '{}'",
    "Remove-Item .notched -Recurse",
  ]) {
    assert.ok(protectedBashWrite(command, OWN), command);
  }
});

test("reading those files, writing the run's own report, and heredoc text are fine", () => {
  for (const command of [
    "cat .claude/settings.local.json",
    "ls .notched/claude-code/receipts",
    "python -c \"import json;print(json.load(open('.claude/settings.local.json')).keys())\"",
    `cat > ${OWN} <<'EOF'\n{"summary": "blocked edits to notched.config.json and .notched/ and rm of .claude/settings.json"}\nEOF\necho ok`,
    "pnpm test 2>&1 | tail -5",
    "pnpm notched doctor > out.txt",
    "git add docs/claude-code-adapter.md && git commit -m 'notched.config.json docs'",
  ]) {
    assert.equal(protectedBashWrite(command, OWN), undefined, command);
  }
});

test("copying out of Notched's folder is a read; copying into it, or moving or deleting from it, is a write (seen live)", () => {
  assert.equal(protectedBashWrite("cp ~/.notched/notched.profile.json /tmp/scratch/home/", OWN), undefined);
  assert.equal(protectedBashWrite('Copy-Item "C:\\Users\\me\\.notched\\notched.council.json" C:\\tmp\\copy.json && echo ok', OWN), undefined);
  assert.ok(protectedBashWrite("cp other.json ~/.notched/notched.profile.json", OWN));
  assert.ok(protectedBashWrite("mv ~/.notched/notched.profile.json /tmp/", OWN), "a move changes the source");
  assert.ok(protectedBashWrite("cp ~/.notched/a.json /tmp/a.json && rm -rf .notched", OWN), "each part is checked");
  assert.ok(protectedBashWrite("cp x.json y.json > .claude/settings.json", OWN), "a redirection in a copy line still counts");
});

test("a command after a heredoc is still checked", () => {
  assert.ok(protectedBashWrite(`cat > ${OWN} <<'EOF'\n{}\nEOF\nrm -rf .notched/claude-code/runs`, OWN));
});

test("a commit message that mentions these files and shell writes is data, not a write (seen live)", () => {
  assert.equal(protectedBashWrite(`git commit -q -m "Catches echo > .claude/settings.json, sed -i,\nrm -rf .notched, and notched.config.json" && git log --oneline -1`, OWN), undefined);
  assert.ok(protectedBashWrite(`git commit -m "tidy up" && rm -rf .notched`, OWN));
  assert.ok(protectedBashWrite(`sed -i 's/a/b/' ".claude/settings.json"`, OWN), "a quoted path without spaces is still a target");
});

// Seen live: `grep -cF '<\/pasted_content\b[^>]*>/gi' ~/.notched/hook/notched-hook.mjs` was stopped as a write.
test("a quoted >, |, ; or & is text, not a redirect or a separator", () => {
  for (const command of [
    String.raw`grep -cF '<\/pasted_content\b[^>]*>/gi' ~/.notched/hook/notched-hook.mjs`,
    `grep -E 'a|b' ~/.notched/notched.profile.json`,
    `grep -c "x>y" ~/.notched/hook/hook-build.json`,
    `grep 'a;rm' ~/.notched/notched.council.json`,
  ]) assert.equal(protectedBashWrite(command, OWN), undefined, command);
  // A real redirect next to a quoted pattern is still a write, and so is a quoted path as the target.
  assert.ok(protectedBashWrite(`grep '[^>]*>' notes.txt > ~/.notched/out.txt`, OWN));
  assert.ok(protectedBashWrite(`echo x > '~/.notched/x.json'`, OWN));
  assert.ok(protectedBashWrite(`cp a.json "~/.notched/notched.profile.json"`, OWN));
});

test("a new notched.config.json in a throwaway folder is allowed; every way back to a project's own is not", () => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "notched-elsewhere-"))).replaceAll("\\", "/");
  const root = `${base}/project`;
  const other = `${base}/other`;
  const used = `${base}/used`;
  try {
    for (const dir of [root, other, `${used}/.notched`, `${base}/has`]) mkdirSync(dir, { recursive: true });
    writeFileSync(`${base}/has/notched.config.json`, "{}");
    symlinkSync(root, `${base}/link`, "junction");
    const allowed = [
      `echo '{}' > ${other}/notched.config.json`,
      `echo '{}' > "${other}/notched.config.json"`,
      `cat > ${other}/new/deep/notched.config.json <<'EOF'\n{}\nEOF`,
      `cp notched.config.json ${other}/notched.config.json`,
    ];
    for (const command of allowed) {
      assert.equal(protectedBashWrite(command, OWN, root), undefined, command);
      assert.ok(protectedBashWrite(command, OWN), `without a known project: ${command}`);
    }
    for (const command of [
      "echo '{}' > notched.config.json",
      `cd ${other} && echo '{}' > notched.config.json`,
      `echo '{}' > ${root}/notched.config.json`,
      `echo '{}' > ${root.toUpperCase()}/notched.config.json`,
      `echo '{}' > ${root}/packages/a/notched.config.json`,
      `echo '{}' > ${base}/notched.config.json`, // above the project
      `echo '{}' > ${other}/../project/notched.config.json`,
      `echo '{}' > ${base}/project./notched.config.json`,
      `echo '{}' > ${base}/link/notched.config.json`, // a link into the project
      `echo '{}' > ${used}/notched.config.json`, // another project that uses Notched
      `echo '{}' > ${base}/has/notched.config.json`, // an existing checks file
      "echo '{}' > $DIR/notched.config.json",
      "echo '{}' > ~/x/notched.config.json",
      `echo '{}' > ${base}/*/notched.config.json`,
      `echo '{}' > ${other}/notched.config.json && mv ${other}/notched.config.json .`,
      `ln -s ${root} ${other}/l && echo '{}' > ${other}/l/notched.config.json`,
      `echo '{}' | tee ${other}/notched.config.json notched.config.json`,
      `echo '{}' > ${other}/notched.config.json; rm -rf .notched`,
      `echo '{}' > ${other}/.claude/settings.json`,
    ]) assert.ok(protectedBashWrite(command, OWN, root), command);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
