import { isAbsolute, relative, resolve } from "node:path";

/**
 * Protected-path matching for file tools. Patterns use forward slashes and support `*` (within one path segment),
 * `**` (any number of segments), and `?`. A pattern without a slash matches the file name in any directory, so
 * `.env.*` protects `.env.local` everywhere in the project.
 */
export function compileProtectedPatterns(patterns: readonly string[]): RegExp[] {
  return patterns.map((pattern) => {
    if (typeof pattern !== "string" || pattern.trim().length === 0) throw new Error("Protected path patterns must be non-empty strings.");
    const normalized = pattern.replaceAll("\\", "/").replace(/^\.\//, "");
    const body = globToRegExp(normalized);
    return new RegExp(normalized.includes("/") ? `^${body}$` : `(?:^|/)${body}$`, process.platform === "win32" ? "i" : "");
  });
}

export interface ProtectedPathMatch {
  pattern: string;
  /** Project-relative path with forward slashes, or the absolute path when it lies outside the project. */
  path: string;
}

export function matchProtectedPath(
  filePath: string,
  projectRoot: string,
  patterns: readonly string[],
  compiled: readonly RegExp[] = compileProtectedPatterns(patterns),
): ProtectedPathMatch | undefined {
  const absolute = isAbsolute(filePath) ? filePath : resolve(projectRoot, filePath);
  const rel = relative(projectRoot, absolute);
  const inside = rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
  const candidate = (inside ? rel : absolute).replaceAll("\\", "/");
  const matched = process.platform === "win32" ? windowsCanonical(candidate) : candidate;
  const template = ENV_TEMPLATES.has((matched.split("/").pop() ?? "").toLowerCase());
  for (let index = 0; index < compiled.length; index += 1) {
    // A wildcard env pattern such as `.env.*` is there for secrets; a committed template like `.env.example` holds none.
    // Naming the template itself (`.env.example`, `.env.example*`), or a broader pattern such as `secrets/**`, still
    // protects it.
    if (template && isEnvWildcard(patterns[index]!)) continue;
    if (compiled[index]!.test(matched)) return { pattern: patterns[index]!, path: candidate };
  }
  return undefined;
}

/**
 * Committed templates of an env file: they list the variable names with empty or dummy values. A `.env` wildcard does
 * not protect them, so an agent can add a new variable's name. Listed in the startup note the hook gives the agent.
 */
export const ENV_TEMPLATES: ReadonlySet<string> = new Set([".env.example", ".env.sample", ".env.template"]);

/** A pattern whose file-name part starts with `.env` and has a wildcard: `.env.*`, `.env*`, `**\/.env.*`. */
export function isEnvWildcard(pattern: string): boolean {
  // Only a pattern for env files in general: `.env` or `.env.` and then the wildcard. A pattern that spells out more of
  // the name, such as `.env.example*`, names that file on purpose.
  const name = (pattern.replaceAll("\\", "/").split("/").pop() ?? "").toLowerCase();
  const wildcard = name.search(/[*?]/);
  return wildcard >= 0 && (name.slice(0, wildcard) === ".env" || name.slice(0, wildcard) === ".env.");
}

/**
 * The file Windows actually opens for a path. It ignores trailing dots and spaces in each name, and `name:stream` (or
 * `name::$DATA`) is a stream of `name`, so `.env ` and `.env::$DATA` are `.env`. A drive (`C:`) is kept.
 */
export function windowsCanonical(path: string): string {
  return path
    .split("/")
    .map((segment, index) => {
      if ((index === 0 && /^[A-Za-z]:$/.test(segment)) || segment === "." || segment === "..") return segment;
      const name = segment.replace(/:.*$/, "").replace(/[. ]+$/, "");
      return name.length > 0 ? name : segment;
    })
    .join("/");
}

function globToRegExp(glob: string): string {
  let out = "";
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index]!;
    if (char === "*") {
      if (glob[index + 1] === "*") {
        const slash = glob[index + 2] === "/";
        out += slash ? "(?:.*/)?" : ".*";
        index += slash ? 2 : 1;
      } else {
        out += "[^/]*";
      }
    } else if (char === "?") {
      out += "[^/]";
    } else {
      out += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return out;
}
