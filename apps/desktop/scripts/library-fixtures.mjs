// Writes clearly fake example Profile packages into a folder, so Desktop's Library can be seen with many Profiles.
// They are labelled "Example:" and published by "example"; they are not real methodology and are never shipped.
//
//   node apps/desktop/scripts/library-fixtures.mjs <scratch-home>
//   NOTCHED_HOME=<scratch-home> node node_modules/tsx/dist/cli.mjs apps/desktop/src/cli.ts
//
// The packages go to <scratch-home>/library (Notched's installed-Profile folder under NOTCHED_HOME). The script refuses
// to write into the real ~/.notched.
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const target = process.argv[2];
if (!target) {
  console.error("Usage: node apps/desktop/scripts/library-fixtures.mjs <scratch-home>");
  process.exit(1);
}
const home = resolve(target);
if (home.toLowerCase() === resolve(homedir(), ".notched").toLowerCase()) {
  console.error("Refusing to write example Profiles into your real ~/.notched.");
  process.exit(1);
}

const step = {
  build: { id: "build", role: "builder", instruction: "Example: the agent does the task.", summary: "Your agent does the work.", mandatory: true, requiredCapabilities: [] },
  plan: (mode) => ({ id: "plan", role: "council", instruction: "Example: plan the task.", summary: mode === "required" ? "A plan the agent must account for." : "A plan that guides the agent.", mandatory: false, requiredCapabilities: [], settings: { requirements: mode } }),
  watch: { id: "watch", role: "supervisor", instruction: "Example: watch the work.", summary: "Supervisor watches while it works.", mandatory: false, requiredCapabilities: [] },
  review: (block) => ({ id: "review", role: "supervisor", instruction: "Example: review the claims.", summary: "Supervisor checks its claims at the end.", mandatory: true, requiredCapabilities: [], settings: { review: "final", block } }),
  gate: { id: "gate", role: "gate", instruction: "Example: run the project's checks.", summary: "Your checks run before it may finish.", mandatory: true, requiredCapabilities: [] },
};

const editions = {
  light: { id: "light", label: "Light", steps: [step.build, step.gate] },
  standard: { id: "standard", label: "Standard", steps: [step.plan("advisory"), step.build, step.watch, step.gate] },
  strict: { id: "strict", label: "Strict", steps: [step.plan("required"), step.build, step.watch, step.review("unverified"), step.gate] },
  careful: { id: "careful", label: "Careful", steps: [step.plan("required"), step.build, step.review("contradicted"), step.gate] },
};

const profiles = [
  ["bug-hunter", "Bug Hunter", "Example: reproduce the bug with a failing test, then fix it.", ["bug-fixing", "tests"], ["regression"], "general", ["light", "standard"], ["local"]],
  ["feature-flow", "Feature Flow", "Example: plan a new feature in small steps and check each one.", ["new-features"], ["typescript", "react"], "web", ["light", "standard", "strict"], ["local"]],
  ["safe-refactor", "Safe Refactor", "Example: change structure without changing behaviour.", ["refactoring", "tests"], ["monorepo"], "general", ["standard", "strict"], ["local"]],
  ["test-first", "Test First", "Example: write the tests before the code, and hold the agent to them.", ["tests", "new-features"], ["tdd"], "general", ["standard", "strict"], ["local"]],
  ["secure-change", "Secure Change", "Example: extra care around auth, payments, and secrets.", ["security"], ["auth", "payments"], "web", ["careful", "strict"], ["hosted"]],
  ["data-pipeline", "Data Pipeline", "Example: checks for data jobs, schemas, and notebooks.", ["data"], ["python", "sql"], "data", ["light", "standard"], ["local"]],
  ["docs-writer", "Docs Writer", "Example: keep documentation in step with the code.", ["docs"], ["markdown"], "general", ["light"], ["local"]],
  ["ui-polish", "UI Polish", "Example: small interface changes, checked in the browser.", ["frontend"], ["css", "accessibility"], "web", ["light", "standard"], ["local"]],
];

mkdirSync(join(home, "library"), { recursive: true });
for (const [id, displayName, summary, useCases, tags, sector, editionIds, executionModes] of profiles) {
  const pkg = {
    schemaVersion: "notched.profile/1",
    id,
    version: "0.1",
    displayName,
    defaultIntensityId: editionIds[0],
    metadata: {
      publisherId: "example",
      description: `${summary} This is a fake example Profile for trying Desktop's Library; it is not real methodology.`,
      summary,
      sector,
      executionModes,
      useCases,
      tags,
    },
    intensityVariants: editionIds.map((editionId) => editions[editionId]),
  };
  writeFileSync(join(home, "library", `${id}-0.1.json`), `${JSON.stringify(pkg, null, 2)}\n`);
}
console.log(`Wrote ${profiles.length} example Profiles to ${join(home, "library")}`);
