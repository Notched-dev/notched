// Changes the Supervisor stopped because they are the user's to make, for the user to allow once or deny. Deciding is
// the usual two steps (preview, then confirm), and only from this screen: the Supervisor blocks the agent's commands
// that reach these routes.
import { APPROVAL_MINUTES, decideApproval, listApprovals, type ApprovalRequest } from "@notched/home";
import type { ScreenRoutes } from "./routes.js";

const KIND = "approval-decide";

export async function readApprovalsView() {
  const all = await listApprovals();
  const now = Date.now();
  return {
    minutes: APPROVAL_MINUTES,
    pending: all.filter((item) => item.status === "pending").map(view),
    recent: all.filter((item) => item.status !== "pending").slice(0, 5).map((item) => ({ ...view(item), status: item.status === "allowed" && item.expiresAt && Date.parse(item.expiresAt) <= now ? "expired" : item.status })),
  };
}

function view(item: ApprovalRequest) {
  return { id: item.id, project: item.projectPath, runId: item.runId, path: item.path, reason: item.reason, requestedAt: item.requestedAt, status: item.status, ...(item.expiresAt ? { expiresAt: item.expiresAt } : {}) };
}

export const approvalRoutes: ScreenRoutes = async (url, method, request, response, helpers) => {
  if (url.pathname === "/api/approvals" && method === "GET") {
    helpers.sendJson(response, 200, await readApprovalsView());
    return true;
  }
  if (url.pathname === "/api/approvals/preview" && method === "POST") {
    const body = (await helpers.readJsonBody(request)) as Record<string, unknown> | null;
    const id = body?.["id"];
    const decision = body?.["decision"];
    if (typeof id !== "string" || (decision !== "allow" && decision !== "deny")) throw helpers.fail(400, "id and decision (allow or deny) are required.");
    const found = (await listApprovals()).find((item) => item.id === id && item.status === "pending");
    if (!found) throw helpers.fail(404, "That request is no longer waiting.");
    helpers.sendJson(response, 200, {
      token: helpers.previews.remember(KIND, { projectId: found.projectId, id, decision }),
      change: decision === "allow" ? `The agent may make this change to ${found.path} for ${APPROVAL_MINUTES} minutes, in this run only. It is recorded with the run.` : "The change stays blocked.",
    });
    return true;
  }
  if (url.pathname === "/api/approvals/apply" && method === "POST") {
    const body = (await helpers.readJsonBody(request)) as Record<string, unknown> | null;
    if (body?.["confirm"] !== true || typeof body["token"] !== "string") throw helpers.fail(400, "Deciding needs a preview token and confirm:true.");
    const plan = helpers.previews.take(KIND, body["token"]) as { projectId: string; id: string; decision: "allow" | "deny" } | undefined;
    if (!plan) throw helpers.fail(400, "Unknown, expired, or already used preview token. Preview again.");
    await decideApproval(plan.projectId, plan.id, plan.decision);
    helpers.sendJson(response, 200, await readApprovalsView());
    return true;
  }
  return false;
};
