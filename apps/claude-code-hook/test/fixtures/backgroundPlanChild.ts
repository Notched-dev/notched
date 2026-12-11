// The background planner process, as the hook starts it, with a planner that answers from the prompt it was handed
// (so the test can see the prompt crossed the pipe) instead of calling a model.
import { runBackgroundPlan } from "../../src/backgroundPlanner.js";

await runBackgroundPlan(async (_run, prompt) => ({
  requirements: [{ id: "from-child", description: `Planned for a prompt of ${prompt.length} characters.` }],
  contextLines: ["Planned in the child."],
}));
