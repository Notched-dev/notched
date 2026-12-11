import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The folder `notched install` treats as Notched's own: where the built hook bundle and the default settings files
 * live. It is the release folder for an installed Notched, and the repository root when the CLI runs from a checkout.
 *
 * `notched install` used to work this out as four folders above the adapter's source file, which is correct only inside
 * the repository. A bundled CLI has no source folders to count, so the release folder says what it is with a
 * `release.json` file at its root, and this walks up to find it. A bundle built inside the checkout (`apps/cli/dist`)
 * sits as deep as the source does, so the fallback covers running the bundle from the repository too.
 */
export const RELEASE_MARKER = "release.json";

export function installationRoot(cliUrl: string = import.meta.url): string {
  const start = dirname(fileURLToPath(cliUrl));
  let folder = start;
  for (let depth = 0; depth < 5; depth += 1) {
    if (existsSync(join(folder, RELEASE_MARKER))) return folder;
    const parent = dirname(folder);
    if (parent === folder) break;
    folder = parent;
  }
  return resolve(start, "../../..");
}

/** How the user runs Notched: `notched` from an installed release, `pnpm notched` from a checkout. */
export function notchedCommand(cliUrl: string = import.meta.url): string {
  return existsSync(join(installationRoot(cliUrl), RELEASE_MARKER)) ? "notched" : "pnpm notched";
}

/** Guidance text is written for a checkout (`pnpm notched …`); an installed release says `notched …` instead. */
export function inCommandWording(text: string, cliUrl: string = import.meta.url): string {
  const command = notchedCommand(cliUrl);
  return command === "pnpm notched" ? text : text.replaceAll("pnpm notched", command);
}
