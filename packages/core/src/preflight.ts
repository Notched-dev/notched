import type { AdapterDescriptor } from "@notched/contracts";
import type { ProfileIntensity } from "@notched/profiles";

export interface PreflightIssue {
  stepId: string;
  capability: string;
  message: string;
  required: boolean;
}

export interface PreflightResult {
  ready: boolean;
  adapter: AdapterDescriptor;
  checkedSteps: string[];
  issues: PreflightIssue[];
  warnings: PreflightIssue[];
}

export function evaluatePreflight(intensity: ProfileIntensity, adapter: AdapterDescriptor): PreflightResult {
  const available = new Set(adapter.capabilities);
  const issues: PreflightIssue[] = [];
  const warnings: PreflightIssue[] = [];
  const checkedSteps: string[] = [];
  for (const step of intensity.steps) {
    checkedSteps.push(step.id);
    for (const capability of step.requiredCapabilities) {
      if (!available.has(capability)) {
        const issue = {
          stepId: step.id,
          capability,
          message: `Mandatory step '${step.id}' requires unavailable adapter capability '${capability}'.`,
          required: step.mandatory,
        };
        if (step.mandatory) issues.push(issue);
        else warnings.push({ ...issue, message: `Optional step '${step.id}' cannot use unavailable adapter capability '${capability}'.` });
      }
    }
  }
  return { ready: issues.length === 0, adapter: structuredClone(adapter), checkedSteps, issues, warnings };
}
