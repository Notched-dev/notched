// Which model a Profile's checker or steering step runs on. The Profile names a kind (and maybe a preferred model);
// this machine's Supervisor settings say what each kind means with an own key. On Notched Hosted the call carries the
// Profile step, so Hosted runs that step's own model when the Profile names one, else its model for the kind.
import type { SuperviseContext } from "@notched/adapter-claude-code";
import { providerReady, type ModelCallInput, type ProviderEnvironment, type ProviderId } from "@notched/models";
import { loadSupervisorConfig, supervisorModelFor } from "@notched/supervisor";

export interface ProfileModel { provider: ProviderId; model: string; profileStep?: NonNullable<ModelCallInput["profileStep"]> }

export async function profileModel(context: SuperviseContext, step: string, choice: { kind: "fast" | "balanced" | "strong"; prefer?: string }, env: ProviderEnvironment): Promise<ProfileModel> {
  const profile = context.run.setup?.profile;
  const config = await loadSupervisorConfig(context.projectRoot, { ...(profile ? { profileId: profile.profileId } : {}) });
  const picked = config.provider === "hosted" ? { provider: "hosted" as const, model: choice.kind } : supervisorModelFor(config, choice, env);
  if (!providerReady(picked.provider, env)) throw new Error(`no key for ${picked.provider}`);
  return { provider: picked.provider, model: picked.model, ...(profile ? { profileStep: { profileId: profile.profileId, version: profile.version, step } } : {}) };
}
