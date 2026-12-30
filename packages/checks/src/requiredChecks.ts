// A Profile names the checks it requires by their usual ids (`test`, `typecheck`, `lint`). A project may name the same
// check differently (`test-suite`, `types`). This matches a required id to the project's check by name first, then by
// what the check runs, and only when exactly one check fits: Notched never guesses between two.

export type CheckRole = "test" | "typecheck" | "lint" | "build";

const ROLE_ALIASES: Record<CheckRole, readonly string[]> = {
  test: ["test", "tests", "unit", "spec"],
  typecheck: ["typecheck", "types", "tsc", "type-check", "typescript", "mypy", "pyright"],
  lint: ["lint", "eslint", "ruff", "clippy", "check-lint"],
  build: ["build", "compile"],
};

/** What a check does, from its id and command: `pnpm test`, `pytest`, `go test ./...`, `tsc --noEmit`, `eslint .`. */
export function checkRole(id: string, argv: readonly string[]): CheckRole | undefined {
  const words = [id, ...argv].flatMap((part) => part.toLowerCase().split(/[\s/\\:._-]+/)).filter(Boolean);
  const has = (...names: string[]) => names.some((name) => words.includes(name));
  if (has("test", "tests", "pytest", "vitest", "jest", "mocha", "ava", "rspec", "phpunit")) return "test";
  if (has("typecheck", "tsc", "mypy", "pyright") || (has("type") && has("check"))) return "typecheck";
  if (has("lint", "eslint", "ruff", "clippy", "flake8", "pylint", "golangci")) return "lint";
  if (has("build", "compile")) return "build";
  return undefined;
}

export function roleOfRequired(requiredId: string): CheckRole | undefined {
  const id = requiredId.toLowerCase();
  return (Object.keys(ROLE_ALIASES) as CheckRole[]).find((role) => ROLE_ALIASES[role].includes(id));
}

export interface RequiredCheckMatch {
  /** Required id → the project's check id that stands for it. */
  matched: Map<string, string>;
  /** Matches made by what the check runs, not by its id (the receipt says so). */
  byRole: Array<{ required: string; checkId: string; role: CheckRole }>;
  /** Required id → every check that must pass for it, when several found setups stand for it together. */
  together: Map<string, string[]>;
  /** Required ids with no single matching check, with a sentence saying what to do. */
  missing: Array<{ required: string; advice: string }>;
}

/**
 * `together`: the checks were found in several folders, not named by a person, so all that do the required job must
 * pass. For checks from a config file Notched keeps to one, and never guesses between two.
 */
export function matchRequiredChecks(required: readonly string[], checks: ReadonlyArray<{ id: string; argv: readonly string[] }>, options: { together?: boolean } = {}): RequiredCheckMatch {
  const matched = new Map<string, string>();
  const together = new Map<string, string[]>();
  const byRole: RequiredCheckMatch["byRole"] = [];
  const missing: RequiredCheckMatch["missing"] = [];
  const names = checks.map((check) => `'${check.id}'`).join(", ") || "none";
  for (const id of required) {
    const role = roleOfRequired(id);
    if (options.together && role) {
      const all = checks.filter((check) => check.id === id || (!required.includes(check.id) && checkRole(check.id, check.argv) === role));
      if (all.length > 1) {
        matched.set(id, all[0]!.id);
        together.set(id, all.map((check) => check.id));
        continue;
      }
    }
    if (checks.some((check) => check.id === id)) { matched.set(id, id); continue; }
    const fits = role ? checks.filter((check) => !required.includes(check.id) && checkRole(check.id, check.argv) === role) : [];
    if (role && fits.length === 1) {
      matched.set(id, fits[0]!.id);
      byRole.push({ required: id, checkId: fits[0]!.id, role });
    } else if (fits.length > 1) {
      missing.push({ required: id, advice: `'${id}' could be any of ${fits.map((check) => `'${check.id}'`).join(", ")}; name the one this Profile should use '${id}' in the project's checks (notched.config.json).` });
    } else {
      missing.push({ required: id, advice: `no check here ${role ? `runs ${role === "test" ? "tests" : role === "typecheck" ? "a type check" : role}` : `is named '${id}'`} (the project's checks: ${names}); add one with the id '${id}' to the project's checks (notched.config.json).` });
    }
  }
  return { matched, byRole, together, missing };
}
