import type { ExpectedGateFinding, GateSource } from "@notched/contracts";

export interface TaskRequirement {
  id: string;
  description: string;
  mandatory: true;
}

export interface ExternalRule {
  id: string;
  scope: "project" | "team" | "user";
  description: string;
  mandatory: true;
}

export interface EvaluatorPlan {
  id: string;
  mandatory: boolean;
}

export function expectedGateFindings(
  requirements: TaskRequirement[],
  rules: ExternalRule[],
  evaluators: EvaluatorPlan[],
): ExpectedGateFinding[] {
  const expected: ExpectedGateFinding[] = [
    ...requirements.map((item) => ({ id: item.id, source: "requirement" as GateSource })),
    ...rules.map((item) => ({ id: item.id, source: "rule" as GateSource })),
    ...evaluators.filter((item) => item.mandatory).map((item) => ({ id: item.id, source: "evaluator" as GateSource })),
  ];
  const keys = new Set<string>();
  for (const item of expected) {
    const key = `${item.source}:${item.id}`;
    if (keys.has(key)) throw new Error(`Duplicate required Gate id '${key}'.`);
    keys.add(key);
  }
  return expected;
}
