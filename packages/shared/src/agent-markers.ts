/**
 * The environment variables by which Ratchet knows an agent (vendored Ratchet `src/vouch.mjs`, its FLOW.md F24,
 * NX-21). Ratchet refuses an agent the commands only a person may run: `trust`, `integration adopt`,
 * `task drop-check`, `flaky confirm`, and a `config set` that turns a gate down. Every command the interface runs
 * is a person's (a click, or a console proposal the person confirmed), so the server leaves these out of Ratchet's
 * environment even when it was itself started in an agent's shell; so do the sandbox tools, which stand for the
 * owner. `RATCHET_ROLE` is left out with every `RATCHET_*` variable already.
 */
export const AGENT_MARKERS: readonly string[] = Object.freeze([
  'RATCHET_ROLE',
  'CLAUDECODE',
  'DSH_SHELL',
  'DSH_SESSION_ID',
  'CODEX_TOOL_CALL_ID',
  'CODEX_SANDBOX',
  'CODEX_SANDBOX_NETWORK_DISABLED',
  'AI_AGENT',
])
