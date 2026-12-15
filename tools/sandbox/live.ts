/**
 * Real agents in sandboxes (TESTING §3 A, WP Q4): runner presets and the guard every live sandbox passes.
 *
 * Allowed (CLAUDE.md rule 4): Claude Haiku or Sonnet through Ratchet's `claude` runner, Codex through the
 * `command` runner, scripted agents. Never a DSH runner, never the local model or its router, never Opus or
 * Fable, never a project outside the sandbox roots.
 */
import { tmpdir } from 'node:os'
import { isAbsolute, relative, resolve } from 'node:path'

export const HAIKU = 'claude-haiku-5-5'
export const SONNET = 'claude-sonnet-5-5'

/**
 * A Claude Code runner, kept apart from the user's own Claude setup: no user settings (hooks, plugins), no
 * MCP servers, no slash commands, no saved session, and a spending cap per run.
 */
export function claudeRunner(model: typeof HAIKU | typeof SONNET, { frontier = true, maxUsd = 0.5 } = {}) {
  return {
    preset: 'claude',
    model,
    frontier,
    permissionMode: 'acceptEdits',
    allowedTools: ['Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep'],
    extraArgs: [
      '--setting-sources',
      'project,local',
      '--strict-mcp-config',
      '--disable-slash-commands',
      '--no-session-persistence',
      '--max-budget-usd',
      String(maxUsd),
    ],
  }
}

/** Codex as a reviewer through the `command` runner, as a long-running project does (text log on stderr). */
export function codexRunner({ frontier = true } = {}) {
  return {
    preset: 'command',
    format: 'text',
    frontier,
    argv: [
      'codex',
      'exec',
      '--skip-git-repo-check',
      '--ephemeral',
      '-c',
      'approval_policy="never"',
      '-c',
      'model_reasoning_effort="low"',
      '-s',
      'workspace-write',
      '--add-dir',
      '{outDir}',
      '-',
    ],
  }
}

/** Timings for real agents: minutes, not seconds; and a small daily budget in case a loop misbehaves. */
export const LIVE_CONFIG = Object.freeze({
  limits: { attemptSeconds: 900 },
  monitor: { pollSeconds: 1, killGraceSeconds: 5, stallSeconds: 600, silenceSeconds: 600 },
  tick: { maxSeconds: 1800 },
  verification: { timeoutSec: 900, canary: { required: false } },
  plan: { timeoutSec: 900 },
  audit: { timeoutSec: 900 },
  budget: { frontier: { maxCallsPerDay: 40, maxUsdPerDay: 10 } },
})

export class LiveGuardError extends Error {}

const FORBIDDEN_MODEL = /opus|fable/i
const FORBIDDEN_PROGRAM = /(^|\/)(dsh|local-model|local-model-router|ollama|llama-server)$/
const FORBIDDEN_ARG = /local-model|local-model-router|127\.0\.0\.1:808[67]|localhost:808[67]/

function inside(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

interface RunnerLike {
  preset?: unknown
  model?: unknown
  argv?: unknown
  extraArgs?: unknown
  env?: unknown
}

/**
 * Refuse a configuration a live sandbox must never run: a DSH runner, an Opus or Fable model, the local
 * model or its router, or a project outside the sandbox roots. Throws `LiveGuardError` naming the problem.
 */
export function assertLiveSafe(
  config: { runners?: Record<string, RunnerLike>; worktreeRoot?: string },
  { repo, sandboxRoots }: { repo: string; sandboxRoots: string[] },
): void {
  const roots = sandboxRoots.map((r) => resolve(r))
  if (!roots.some((r) => inside(r, resolve(repo)))) {
    throw new LiveGuardError(`refused: ${repo} is not inside a sandbox root (${roots.join(', ')})`)
  }
  if (typeof config.worktreeRoot !== 'string' || !roots.some((r) => inside(r, resolve(config.worktreeRoot ?? '/')))) {
    throw new LiveGuardError('refused: the work root is not inside the sandbox')
  }
  for (const [name, runner] of Object.entries(config.runners ?? {})) {
    if (runner.preset === 'dsh') throw new LiveGuardError(`refused: runner ${name} is a DSH runner`)
    if (typeof runner.model === 'string' && FORBIDDEN_MODEL.test(runner.model)) {
      throw new LiveGuardError(`refused: runner ${name} uses ${runner.model}`)
    }
    const words = [
      ...(Array.isArray(runner.argv) ? runner.argv : []),
      ...(Array.isArray(runner.extraArgs) ? runner.extraArgs : []),
      ...Object.values(typeof runner.env === 'object' && runner.env !== null ? runner.env : {}),
    ].map(String)
    if (Array.isArray(runner.argv) && FORBIDDEN_PROGRAM.test(String(runner.argv[0]))) {
      throw new LiveGuardError(`refused: runner ${name} starts ${String(runner.argv[0])}`)
    }
    for (const word of words) {
      if (FORBIDDEN_ARG.test(word)) throw new LiveGuardError(`refused: runner ${name} names the local model (${word})`)
      // Fail closed: any argument that mentions Opus or Fable is refused, whatever flag carries it.
      if (FORBIDDEN_MODEL.test(word)) throw new LiveGuardError(`refused: runner ${name} mentions ${word}`)
    }
  }
}

/** The sandbox roots a live sandbox may live under. */
export function sandboxRoots(persistentRoot: string): string[] {
  return [tmpdir(), persistentRoot]
}
