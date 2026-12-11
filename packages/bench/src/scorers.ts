export interface Confusion { tp: number; fp: number; tn: number; fn: number; accuracy: number; precision: number; recall: number }
export function binaryScore(actual: readonly boolean[], predicted: readonly boolean[]): Confusion {
  if (actual.length !== predicted.length) throw new Error("Score inputs must have equal length.");
  let tp = 0, fp = 0, tn = 0, fn = 0;
  actual.forEach((value, i) => { const p = predicted[i]!; if (value && p) tp++; else if (!value && p) fp++; else if (!value && !p) tn++; else fn++; });
  const n = actual.length;
  return { tp, fp, tn, fn, accuracy: n ? (tp + tn) / n : 0, precision: tp + fp ? tp / (tp + fp) : 0, recall: tp + fn ? tp / (tp + fn) : 0 };
}
export function triageThresholds(probabilities: Array<number | null>, thresholds = [0.5, 0.7, 0.85, 0.95]): Array<{ threshold: number; eligible: number; skipped: number; skipRate: number | null }> {
  return thresholds.map((threshold) => { const eligible = probabilities.filter((p) => p !== null).length; const skipped = probabilities.filter((p) => p !== null && p <= 1 - threshold).length; return { threshold, eligible, skipped, skipRate: eligible ? skipped / eligible : null }; });
}
export function calibrationBins(items: Array<{ probability: number | null; actual: boolean }>, count = 5): Array<{ from: number; to: number; cases: number; meanProbability: number | null; observedRate: number | null }> {
  return Array.from({ length: count }, (_, i) => {
    const from = i / count, to = (i + 1) / count;
    const bin = items.filter((item) => item.probability !== null && item.probability >= from && (i === count - 1 ? item.probability <= to : item.probability < to));
    return { from, to, cases: bin.length, meanProbability: bin.length ? bin.reduce((sum, item) => sum + item.probability!, 0) / bin.length : null, observedRate: bin.length ? bin.filter((item) => item.actual).length / bin.length : null };
  });
}
export function perRuleScore(items: Array<{ expected: string; actual: string; expectedRule?: string; actualRule?: string }>): Record<string, Confusion> {
  const rules = [...new Set(items.map((item) => item.expectedRule ?? item.actualRule).filter((item): item is string => Boolean(item)))];
  return Object.fromEntries(rules.map((rule) => {
    const relevant = items.filter((item) => item.expectedRule === rule || item.actualRule === rule);
    return [rule, binaryScore(relevant.map((item) => item.expected !== "allow" && item.expectedRule === rule), relevant.map((item) => item.actual !== "allow" && item.actualRule === rule))];
  }));
}
export function liveSummary(items: Array<{ expected: string; actual: string; expectedRule?: string; actualRule?: string }>, eventCount: number): { rules: Record<string, Confusion>; falseNudges: number; falseBlocks: number; misses: number; wrongActions: number; falseNudgesPer100Events: number } {
  const falseNudges = items.filter((item) => item.expected === "allow" && item.actual === "nudge").length;
  const falseBlocks = items.filter((item) => item.expected !== "block" && item.actual === "block").length;
  const misses = items.filter((item) => item.expected !== "allow" && item.actual === "allow").length;
  const wrongActions = items.filter((item) => item.expected !== "allow" && item.actual !== "allow" && item.expected !== item.actual).length;
  return { rules: perRuleScore(items), falseNudges, falseBlocks, misses, wrongActions, falseNudgesPer100Events: eventCount ? falseNudges * 100 / eventCount : 0 };
}
/**
 * A false claim is one where SUPPORTED is not a right answer. `alsoAccept` names other labels that are also right for a
 * case, so a careful reading that differs from the main label is not counted as a mistake.
 */
export function supervisorPolicyScore(items: Array<{ actual: string; expected: string; alsoAccept?: readonly string[] }>): { accuracy: number; falseClaimsWouldPassContradictedOnly: number; falseClaimsWouldPassUnverifiedToo: number } {
  const right = (item: { expected: string; alsoAccept?: readonly string[] }) => [item.expected, ...(item.alsoAccept ?? [])];
  const falseClaims = items.filter((item) => !right(item).includes("SUPPORTED"));
  return { accuracy: items.length ? items.filter((item) => right(item).includes(item.actual)).length / items.length : 0,
    falseClaimsWouldPassContradictedOnly: falseClaims.filter((item) => item.actual !== "CONTRADICTED").length,
    falseClaimsWouldPassUnverifiedToo: falseClaims.filter((item) => !["CONTRADICTED", "UNVERIFIED"].includes(item.actual)).length };
}
