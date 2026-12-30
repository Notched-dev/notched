import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { notchedHome } from "./index.js";

/**
 * The on/off switch for Notched on this whole machine: Desktop's switch, `notched off` in a terminal, and "notched off"
 * typed in a chat all set it. Off means Notched's hook does nothing at all until it is on again.
 *
 * On is the default, also when the file cannot be read: Notched is only off when a person switched it off.
 */
export const POWER_FILE = "notched.power.json";
export const POWER_SCHEMA = "notched.power/1";

export async function notchedIsOn(environment: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  try {
    const value = JSON.parse(await readFile(join(notchedHome(environment), POWER_FILE), "utf8")) as { schema?: unknown; on?: unknown } | null;
    return !(value?.schema === POWER_SCHEMA && value.on === false);
  } catch {
    return true;
  }
}

export async function switchNotched(on: boolean, environment: NodeJS.ProcessEnv = process.env): Promise<void> {
  const home = notchedHome(environment);
  await mkdir(home, { recursive: true });
  const temporary = join(home, `${POWER_FILE}.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, `${JSON.stringify({ schema: POWER_SCHEMA, on, at: new Date().toISOString() }, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
    await rename(temporary, join(home, POWER_FILE));
  } finally {
    await rm(temporary, { force: true });
  }
}

/** What a person reads after switching, the same everywhere. */
export function powerLine(on: boolean): string {
  return on
    ? "Notched is on, for every project on this computer."
    : "Notched is off, for every project on this computer: it plans nothing, watches nothing and checks nothing until you switch it on again.";
}
