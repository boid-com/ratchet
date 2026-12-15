import { projectAuthorized } from './authorization.mjs'
/**
 * A command an agent runs cannot hold a cycle (FLOW.md F13, FL-13). With `agentCommands.contain: "on"`:
 * every role's prompt says that commands get no input (F13.1); a `claude` runner's process gets no
 * background tasks and a default time limit for each command (F13.2); and a reviewer whose stream said it
 * completed is stopped `afterFinalSec` later if it is still running, its run counted as ended normally
 * (F13.3). Independently, project-authorized roles receive the standing authorization note.
 */

/** Standing authorization shared by workers and every fresh role. */
export const AUTHORIZATION_NOTE = 'Project initiation has already authorized autonomous production within the approved goal, scope and budgets. Do not ask a human to grant that permission again. Make reasonable implementation decisions, record assumptions, and continue. Route technical blockers to the supervisor or authorized operator. Keep your assigned role: workers and reviewers cannot self-approve, weaken checks, change the goal, exceed budgets or undo a user stop. Generic references to human escalation mean the authorized operator for this project; never invent a human decision.'

/** Command input rules (F13.1/NX-11): file tools keep writes visible to the worker plugin. */
export const NO_INPUT_NOTE = 'Commands you run get no input: nothing ever arrives on their standard input, so a command that reads it, such as a bare `cat > file`, waits until its time limit. Write and change files with your file-writing tool, not with a shell command.'

/**
 * @param {object} config
 * @returns {boolean}
 */
export function containOn(config) {
  return config.agentCommands?.contain === 'on'
}

/**
 * A role's prompt as it is recorded and sent (F13.1).
 * @param {object} config
 * @param {string} prompt
 * @returns {string} the prompt with the applicable authorization and command-input notes
 */
export function withInputNote(config, prompt) {
  const notes = [projectAuthorized(config) ? AUTHORIZATION_NOTE : null, containOn(config) ? NO_INPUT_NOTE : null].filter(Boolean)
  return notes.length ? `${prompt.replace(/\n+$/, '')}\n\n${notes.join('\n\n')}\n` : prompt
}

/**
 * The environment Ratchet sets for a `claude` runner (F13.2), below the project's and the runner's own
 * `env`, which win. Claude Code otherwise moves a command past its time limit to the background, and a
 * headless run then waits for it after its last word.
 * @param {object} config
 * @param {object} runner a resolved runner definition
 * @returns {Record<string, string>} empty unless containment is on and the runner is a `claude` runner
 */
export function containedEnv(config, runner) {
  if (!containOn(config) || runner.preset !== 'claude') return {}
  return { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1', BASH_DEFAULT_TIMEOUT_MS: String(config.agentCommands.commandTimeoutSec * 1000) }
}

/**
 * How long a run may go on after its stream said it completed (F13.3): the reviewer's only. A worker's and
 * a planner's product is the directory they leave, which a stop could cut short; a reviewer's is its verdict,
 * written before its last word.
 * @param {object} config
 * @param {string} role
 * @returns {number | null} seconds, or null when the run is not bounded so
 */
export function afterFinalSeconds(config, role) {
  return containOn(config) && role === 'verifier' ? config.agentCommands.afterFinalSec : null
}
