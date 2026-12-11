import type { AdapterDescriptor } from "@notched/contracts";

/** Codex capability claims must be supplied from observed runtime configuration. */
export interface CodexAdapterConfiguration {
  version: string;
  runtimeVersion: string;
  observedCapabilities: string[];
}

export function describeCodexAdapter(configuration: CodexAdapterConfiguration): AdapterDescriptor {
  return {
    id: "codex",
    version: configuration.version,
    runtimeVersion: configuration.runtimeVersion,
    executionMode: "local",
    capabilities: [...new Set(configuration.observedCapabilities)].sort(),
  };
}
