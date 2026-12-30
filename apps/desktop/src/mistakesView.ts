// What agents said Notched got wrong (see adapter-claude-code/mistakes.ts), for `pnpm inspect mistakes`. Read only; no
// screen yet.
import { groupMistakes, readMistakes } from "@notched/adapter-claude-code";
import type { ScreenRoutes } from "./routes.js";

export const mistakeRoutes: ScreenRoutes = async (url, method, _request, response, helpers) => {
  if (url.pathname !== "/api/mistakes") return false;
  if (method !== "GET") helpers.fail(405, "Method not allowed.");
  const all = await readMistakes();
  helpers.sendJson(response, 200, { total: all.length, open: all.filter((item) => item.state === "open").length, groups: groupMistakes(all) });
  return true;
};
