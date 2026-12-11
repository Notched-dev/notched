import { lstat, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { PROJECT_PROFILE_FILE } from "@notched/profiles";

export async function readProfileFileSnapshot(projectRoot: string): Promise<string | undefined> {
  const path = resolve(projectRoot, PROJECT_PROFILE_FILE);
  try {
    const metadata = await lstat(path);
    if (metadata.isSymbolicLink() || !metadata.isFile()) throw new Error(`${PROJECT_PROFILE_FILE} is not a regular file; refusing to write.`);
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Compare the file with the initial snapshot immediately before an atomic replacement. */
export async function writeProfileFileIfUnchanged(projectRoot: string, expectedContents: string | undefined, nextContents: string): Promise<void> {
  const path = resolve(projectRoot, PROJECT_PROFILE_FILE);
  const current = await readProfileFileSnapshot(projectRoot);
  if (current !== expectedContents) throw new Error(`${PROJECT_PROFILE_FILE} changed since it was read; refusing to overwrite it.`);
  if (expectedContents === undefined) {
    try { await writeFile(path, nextContents, { encoding: "utf8", flag: "wx" }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`${PROJECT_PROFILE_FILE} changed since it was read; refusing to overwrite it.`);
      throw error;
    }
    return;
  }

  const temporary = join(projectRoot, `.notched.profile.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, nextContents, { encoding: "utf8", flag: "wx" });
    const latest = await readProfileFileSnapshot(projectRoot);
    if (latest !== expectedContents) throw new Error(`${PROJECT_PROFILE_FILE} changed since it was read; refusing to overwrite it.`);
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}
