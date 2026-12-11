import { isObservedRun } from "./brand.js";

/** Internal receipt boundary: only in-process results returned by the check runner carry this mark. */
export function assertObservedCheckRun(value: unknown): asserts value is object {
  if (!isObservedRun(value)) throw new Error("Observed receipt evidence must come from the Notched check runner.");
}
