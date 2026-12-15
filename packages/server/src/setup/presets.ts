/**
 * The runner each choice of the wizard's configure step writes into `config.json` (PRJ-4: "choose roles and
 * runners from presets"). Settings (SET-1) changes them later; these are only starting points.
 */
import type { RunnerChoice, SetupStepInput } from '@ratchet-ui/shared'

const CLAUDE_TOOLS = ['Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep']

export const RUNNERS: Readonly<Record<RunnerChoice, Readonly<Record<string, unknown>>>> = {
  'claude-sonnet': {
    preset: 'claude',
    model: 'claude-sonnet-5-5',
    frontier: true,
    permissionMode: 'acceptEdits',
    allowedTools: CLAUDE_TOOLS,
  },
  'claude-haiku': {
    preset: 'claude',
    model: 'claude-haiku-5-5',
    frontier: false,
    permissionMode: 'acceptEdits',
    allowedTools: CLAUDE_TOOLS,
  },
  codex: {
    preset: 'command',
    format: 'text',
    frontier: true,
    argv: [
      'codex',
      'exec',
      '--skip-git-repo-check',
      '--ephemeral',
      '-c',
      'approval_policy="never"',
      '-s',
      'workspace-write',
      '--add-dir',
      '{outDir}',
      '-',
    ],
  },
}

type Json = Record<string, unknown>
const object = (value: unknown): Json =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {}

/**
 * `config.json` as Ratchet wrote it, with the configure step's choices: what no agent may change, how the
 * work is tested, the worker and an optional reviewer. Everything else is kept as it was.
 */
export function configured(current: unknown, input: SetupStepInput<'configure'>): Json {
  const config = object(current)
  const project = object(config.project)
  const runners: Json = { ...object(config.runners), worker: RUNNERS[input.worker] }
  if (input.reviewer !== null) runners.reviewer = RUNNERS[input.reviewer]
  else delete runners.reviewer
  return {
    ...config,
    project: {
      ...project,
      protected: input.protected,
      setup: { ...object(project.setup), cmd: input.setup },
      regression: { ...object(project.regression), cmd: input.regression, format: input.format },
    },
    runners,
    roles: { ...object(config.roles), worker: ['worker'], verifier: input.reviewer === null ? null : 'reviewer' },
    verification: { ...object(config.verification), mode: input.reviewer === null ? 'off' : 'required' },
  }
}
