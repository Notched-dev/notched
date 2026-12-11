/** Where an adapter runs Notched's steps. Official BYOK was dropped on 2026-12-05. */
export type ExecutionMode = "local" | "hosted";

export interface AdapterDescriptor {
  id: string;
  version: string;
  runtimeVersion: string;
  executionMode: ExecutionMode;
  capabilities: string[];
}
