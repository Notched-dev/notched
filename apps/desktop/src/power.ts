import { notchedIsOn, switchNotched } from "@notched/home";
import type { ScreenRoutes } from "./routes.js";

/** GET and POST /api/power { on }. One click and back again with another, so it saves without a preview. */
export const powerRoutes: ScreenRoutes = async (url, method, request, response, h) => {
  if (url.pathname !== "/api/power") return false;
  if (method === "POST") {
    const body = (await h.readJsonBody(request)) as { on?: unknown } | null;
    if (typeof body?.on !== "boolean") return h.fail(400, "on must be true or false.");
    await switchNotched(body.on);
  } else if (method !== "GET") h.fail(405, "Method not allowed.");
  h.sendJson(response, 200, { on: await notchedIsOn() });
  return true;
};
