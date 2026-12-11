const observedRuns = new WeakSet<object>();

export function markObserved<T extends object>(result: T): T {
  observedRuns.add(result);
  return result;
}

export function isObservedRun(result: unknown): result is object {
  return typeof result === "object" && result !== null && observedRuns.has(result);
}
