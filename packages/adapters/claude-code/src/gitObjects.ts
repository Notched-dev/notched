import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

/**
 * Reading git's stored objects without starting a process per question. Every new git process is checked by the
 * virus scanner on Windows, and one stop asked the same things many times over. A tree id names its contents for good,
 * so what was read from one can be kept.
 */
const run = promisify(execFile);
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_KEPT = 500;
const kept = new Map<string, Promise<unknown>>();

function remember<T>(key: string, read: () => Promise<T>): Promise<T> {
  let found = kept.get(key) as Promise<T> | undefined;
  if (!found) {
    if (kept.size >= MAX_KEPT) kept.clear();
    found = read();
    kept.set(key, found);
    // A failure is not an answer: the next caller asks git again.
    found.catch(() => kept.delete(key));
  }
  return found;
}

/** The output of a git command whose arguments name only trees by id, so the same command always answers the same. */
export function gitTreeOutput(cwd: string, args: readonly string[], timeoutMs = 20_000): Promise<string> {
  return remember([cwd, ...args].join("\0"), async () => (await run("git", [...args], { cwd, timeout: timeoutMs, windowsHide: true, maxBuffer: 32 * 1024 * 1024 })).stdout);
}

/**
 * The text of many `<tree id>:<path>` files, through one `git cat-file --batch`, in the order asked. Undefined for one
 * that is not a file there or is over 8 MB. Rejects when git cannot be run.
 */
export function readTreeFiles(cwd: string, specs: readonly string[], timeoutMs = 20_000): Promise<Array<string | undefined>> {
  const key = (spec: string) => `${cwd}\0file\0${spec}`;
  // A name with a line break cannot go through the batch's line-by-line input.
  const fits = (spec: string) => !/[\r\n]/.test(spec);
  const known = new Map(specs.filter((spec) => kept.has(key(spec))).map((spec) => [spec, kept.get(key(spec)) as Promise<string | undefined>]));
  const missing = [...new Set(specs.filter((spec) => fits(spec) && !known.has(spec)))];
  const answers = missing.length ? catFileBatch(cwd, missing, timeoutMs) : Promise.resolve([]);
  // The promises are held here too: a full cache may be emptied while they are being added.
  const read = new Map(missing.map((spec, index) => [spec, remember(key(spec), async () => (await answers)[index])]));
  return Promise.all(specs.map((spec) => read.get(spec) ?? known.get(spec) ?? Promise.resolve(undefined)));
}

function catFileBatch(cwd: string, specs: readonly string[], timeoutMs: number): Promise<Array<string | undefined>> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["cat-file", "--batch"], { cwd, windowsHide: true, stdio: ["pipe", "pipe", "ignore"], timeout: timeoutMs });
    const chunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.on("error", reject);
    child.stdin.on("error", () => undefined);
    child.on("close", (code) => {
      if (code !== 0) return reject(new Error("git cat-file could not read the files"));
      const out = Buffer.concat(chunks);
      const files: Array<string | undefined> = [];
      let at = 0;
      for (let index = 0; index < specs.length; index++) {
        const end = out.indexOf(10, at);
        if (end < 0) return reject(new Error("git cat-file's answer ended early"));
        // "<object> <type> <size>", then the contents; or "<asked> missing".
        const header = /^[0-9a-f]{40,64} (\w+) (\d+)$/.exec(out.toString("utf8", at, end));
        at = end + 1;
        if (!header) { files.push(undefined); continue; }
        const size = Number(header[2]);
        if (out.length < at + size) return reject(new Error("git cat-file's answer ended early"));
        files.push(header[1] === "blob" && size <= MAX_FILE_BYTES ? out.toString("utf8", at, at + size) : undefined);
        at += size + 1;
      }
      resolve(files);
    });
    child.stdin.end(`${specs.join("\n")}\n`);
  });
}
