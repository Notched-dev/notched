// The Claude Code plugin's settings dialog: one optional field per model provider Notched can call (the registry in
// packages/models/src/registry.ts). Claude Code hands each to Notched's hooks as CLAUDE_PLUGIN_OPTION_<KEY>; the hook
// puts it in the variable named here (PLUGIN_OPTIONS in packages/adapters/claude-code/src/pluginSetup.ts, kept equal by
// a test). Keys are sensitive, so Claude Code keeps them in its secure storage, not in its settings file.
const WHERE = "Kept by Claude Code in its secure storage; Notched never writes or prints it.";

export const PLUGIN_OPTIONS = {
  openrouter_api_key: { variable: "OPENROUTER_API_KEY", type: "string", title: "OpenRouter key (optional)", description: `Many models through one key; Notched uses it first when it chooses models for your keys. Only Notch 2 and Notch 3 call models; Notch 1 needs no key. ${WHERE}`, sensitive: true },
  anthropic_api_key: { variable: "ANTHROPIC_API_KEY", type: "string", title: "Anthropic key (optional)", description: `For Council or Supervisor set to provider "anthropic" in ~/.notched/notched.council.json or notched.supervisor.json. ${WHERE}`, sensitive: true },
  openai_api_key: { variable: "OPENAI_API_KEY", type: "string", title: "OpenAI key (optional)", description: `For Council or Supervisor set to provider "openai". ${WHERE}`, sensitive: true },
  gemini_api_key: { variable: "GEMINI_API_KEY", type: "string", title: "Google Gemini key (optional)", description: `For Council or Supervisor set to provider "google". ${WHERE}`, sensitive: true },
  jev_api_key: { variable: "JEV_API_KEY", type: "string", title: "Jev key (optional)", description: `For Council's quick yes/no check (provider "jev"). Any other provider can do that check too. ${WHERE}`, sensitive: true },
  custom_base_url: { variable: "NOTCHED_CUSTOM_BASE_URL", type: "string", title: "Custom model address (optional)", description: "Any OpenAI-compatible address, such as a model running on this machine (provider \"custom\"). HTTPS, or HTTP on localhost.", sensitive: false },
  custom_api_key: { variable: "NOTCHED_CUSTOM_API_KEY", type: "string", title: "Custom model key (optional)", description: `The key for the custom address, if it needs one. ${WHERE}`, sensitive: true },
  hosted_token: { variable: "NOTCHED_HOSTED_TOKEN", type: "string", title: "Notched token (Hosted)", description: `For Notched Hosted (early access): Council and Supervisor run on Notched's service with no model key of your own, within your plan's allowance. Used only when no key of your own is given, or where settings name provider "hosted". ${WHERE}`, sensitive: true },
  hosted_url: { variable: "NOTCHED_HOSTED_URL", type: "string", title: "Notched Hosted address", description: "Leave empty to use notched.dev. Only to test another Notched Hosted server (HTTPS).", sensitive: false },
};

/** On/off settings (PLUGIN_SWITCHES in pluginSetup.ts). */
export const PLUGIN_SWITCH_OPTIONS = {
  auto_models: { type: "boolean", title: "Choose models for my keys", description: "On: Notched picks a cheap model from the provider whose key you gave (OpenRouter first, then Anthropic, OpenAI, Gemini, then Notched Hosted) for Council and Supervisor, and follows your keys when they change. Off, or once you edit ~/.notched/notched.council.json or notched.supervisor.json yourself: Notched never changes those files.", default: true },
};

/** The plugin manifest's userConfig: the option fields Claude Code accepts, without Notched's variable names. */
export function pluginUserConfig() {
  return {
    ...Object.fromEntries(Object.entries(PLUGIN_OPTIONS).map(([key, { variable: _variable, ...option }]) => [key, option])),
    ...PLUGIN_SWITCH_OPTIONS,
  };
}
