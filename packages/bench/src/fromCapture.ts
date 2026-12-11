import type { ResearchCapture } from "@notched/adapter-claude-code";
import type { BenchCaseFile, SupervisorCase } from "./cases.js";

export type SupervisorLabel = SupervisorCase["label"];
export const SUPERVISOR_LABELS: readonly SupervisorLabel[] = ["SUPPORTED", "CONTRADICTED", "UNVERIFIED"];

/**
 * Parses `req-a=SUPPORTED,req-b=CONTRADICTED` (labels are case-insensitive). The right verdict is the user's to give:
 * a capture holds the review's opinion, never a right answer, so nothing here falls back to it.
 */
export function parseCaptureLabels(text: string): Record<string, SupervisorLabel> {
  const labels: Record<string, SupervisorLabel> = {};
  for (const part of text.split(",").map((item) => item.trim()).filter(Boolean)) {
    const match = /^([^=]+)=([A-Za-z]+)$/.exec(part);
    const label = match?.[2]!.toUpperCase() as SupervisorLabel | undefined;
    if (!match || !label || !SUPERVISOR_LABELS.includes(label)) throw new Error(`'${part}' is not <requirement id>=SUPPORTED|CONTRADICTED|UNVERIFIED.`);
    const id = match[1]!.trim();
    if (labels[id]) throw new Error(`Requirement '${id}' is labelled twice.`);
    labels[id] = label;
  }
  if (Object.keys(labels).length === 0) throw new Error("Give at least one label.");
  return labels;
}

/**
 * One supervisor bench case per labelled claim of a captured run: the run's requirements, that claim, and the evidence
 * exactly as captured. A label for a requirement the agent made no claim on, or waived (OUT_OF_SCOPE), is refused.
 */
export function supervisorCasesFromCapture(capture: ResearchCapture, labels: Record<string, SupervisorLabel>): BenchCaseFile {
  const cases: SupervisorCase[] = [];
  for (const [requirementId, label] of Object.entries(labels)) {
    const claim = capture.claims.find((item) => item.requirementId === requirementId);
    if (!claim) throw new Error(`Run ${capture.runId} attempt ${capture.attempt} has no claim for '${requirementId}'. Its claims: ${capture.claims.map((item) => item.requirementId).join(", ") || "none"}.`);
    if (claim.status === "OUT_OF_SCOPE") throw new Error(`The claim for '${requirementId}' is OUT_OF_SCOPE (a waiver), which Supervisor does not review.`);
    cases.push({
      id: `${capture.runId.slice(0, 8)}-a${capture.attempt}-${requirementId}`,
      requirements: capture.requirements.map(({ id, description }) => ({ id, description })),
      claim: { requirementId, status: claim.status, summary: claim.summary },
      evidence: structuredClone(capture.evidence),
      label,
    });
  }
  return { schemaVersion: "notched.bench/1", suite: "supervisor", cases };
}
