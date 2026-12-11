export type GateSource = "requirement" | "rule" | "evaluator" | "verification";

export interface ExpectedGateFinding {
  id: string;
  source: GateSource;
}
