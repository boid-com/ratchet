/**
 * The New project wizard's contract (PRODUCT PRJ-4, lane B package B9): what the server finds at a path, a
 * setup session, and the steps it runs. Each step is one real command whose result is kept and shown as it
 * came (F12: nothing hidden behind a spinner).
 */
import * as v from 'valibot'
import { CommandResultSchema } from './commands.ts'

/** The steps, in order. `repository` runs only when the wizard creates the repository. */
export const SETUP_STEPS = ['repository', 'init', 'goal', 'configure', 'doctor', 'schedule'] as const
export const SetupStepSchema = v.picklist(SETUP_STEPS)
export type SetupStep = (typeof SETUP_STEPS)[number]

/** The runners a new project can start with; the exact settings stay editable later (SET-1). */
export const RUNNER_CHOICES = ['claude-sonnet', 'claude-haiku', 'codex'] as const
export const RunnerChoiceSchema = v.picklist(RUNNER_CHOICES)
export type RunnerChoice = (typeof RUNNER_CHOICES)[number]

/**
 * How Ratchet reads the full test suite's result (`project.regression.format`). `count` also needs a pattern
 * (`passCountRegex`), so it is left to Settings; the wizard offers the two that need nothing more.
 */
export const REGRESSION_FORMATS = ['exit', 'tap'] as const
export const RegressionFormatSchema = v.picklist(REGRESSION_FORMATS)
export type RegressionFormat = (typeof REGRESSION_FORMATS)[number]

const AbsolutePath = v.pipe(
  v.string(),
  v.trim(),
  v.minLength(1, 'Name a folder.'),
  v.maxLength(4096),
  v.check((path) => path.startsWith('/'), 'Give the full path, starting with "/".'),
)

/** What is at a path, for the first step. */
export const SetupInspectionSchema = v.strictObject({
  /** The path as the server resolved it. */
  path: v.string(),
  exists: v.boolean(),
  /** An existing directory with nothing in it. */
  empty: v.boolean(),
  /** The top of a git work tree. */
  repository: v.boolean(),
  /** The checked-out branch; null when there is none (no repository, detached head). */
  branch: v.nullable(v.string()),
  /** The branch has at least one commit (`ratchet init` needs one). */
  hasCommit: v.boolean(),
  /** A Ratchet project already lives here (`.ratchet/config.json`). */
  ratchet: v.boolean(),
  /** What the wizard would do here: create a repository, use the one there, or nothing. */
  plan: v.picklist(['create', 'existing', 'refuse']),
  /** Why the wizard cannot start here, in words; null when it can. */
  problem: v.nullable(v.string()),
  /** Starting values for the testing step, read from the repository's files. */
  suggested: v.strictObject({
    regression: v.string(),
    format: RegressionFormatSchema,
    setup: v.string(),
    protected: v.array(v.string()),
  }),
})
export type SetupInspection = v.InferOutput<typeof SetupInspectionSchema>

/** One doctor check, as `ratchet doctor --json` reports it. */
export const DoctorCheckSchema = v.strictObject({
  id: v.string(),
  status: v.picklist(['pass', 'warn', 'fail', 'skip']),
  detail: v.string(),
})
export type DoctorCheck = v.InferOutput<typeof DoctorCheckSchema>

/** One run of one step: the command as it ran and Ratchet's (or git's) answer. */
export const SetupRunSchema = v.strictObject({
  step: SetupStepSchema,
  ok: v.boolean(),
  /** The command line, words as they were passed (`ratchet init --main=main`), for showing. */
  command: v.array(v.string()),
  at: v.string(),
  result: CommandResultSchema,
  /** The doctor's checks; null for every other step. */
  checks: v.nullable(v.array(DoctorCheckSchema)),
})
export type SetupRun = v.InferOutput<typeof SetupRunSchema>

export const SetupSessionSchema = v.strictObject({
  id: v.string(),
  path: v.string(),
  stateDir: v.string(),
  /** The project id Ratchet's timer slug gives this repository (ruling 7). */
  projectId: v.string(),
  plan: v.picklist(['create', 'existing']),
  /** The steps this session runs, in order (no `repository` for an existing repository). */
  steps: v.array(SetupStepSchema),
  /** The latest run of each step that has run. */
  runs: v.array(SetupRunSchema),
  /** The step running now, if any. */
  running: v.nullable(SetupStepSchema),
  /** Whether this Ratchet can set the goal (capability `goal.set`); without it the goal step is refused. */
  canSetGoal: v.boolean(),
  createdAt: v.string(),
})
export type SetupSession = v.InferOutput<typeof SetupSessionSchema>

export const SetupStartRequestSchema = v.strictObject({ path: AbsolutePath })
export type SetupStartRequest = v.InferOutput<typeof SetupStartRequestSchema>

export const SetupSessionResponseSchema = v.strictObject({ session: SetupSessionSchema })
export type SetupSessionResponse = v.InferOutput<typeof SetupSessionResponseSchema>

/** The input of each step. */
export const SetupStepInputSchemas = {
  repository: v.strictObject({}),
  init: v.strictObject({
    mainBranch: v.pipe(v.string(), v.trim(), v.regex(/^[A-Za-z0-9._/-]{1,100}$/, 'Not a branch name.')),
  }),
  /** Write the goal and approve it (`goal set --approve`), or start discovery from a client's brief. */
  goal: v.variant('kind', [
    v.strictObject({
      kind: v.literal('goal'),
      text: v.pipe(v.string(), v.trim(), v.minLength(1, 'Write the goal first.'), v.maxLength(64 * 1024)),
    }),
    v.strictObject({
      kind: v.literal('discovery'),
      brief: v.pipe(v.string(), v.trim(), v.minLength(1, 'Write the brief first.'), v.maxLength(64 * 1024)),
    }),
  ]),
  configure: v.strictObject({
    regression: v.pipe(
      v.string(),
      v.trim(),
      v.minLength(1, 'Name the command that runs the tests.'),
      v.maxLength(2000),
    ),
    format: RegressionFormatSchema,
    setup: v.pipe(v.string(), v.trim(), v.maxLength(2000)),
    protected: v.pipe(
      v.array(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(500))),
      v.minLength(1, 'Name at least one path no agent may change (the tests, for example).'),
      v.maxLength(100),
    ),
    worker: RunnerChoiceSchema,
    reviewer: v.nullable(RunnerChoiceSchema),
  }),
  doctor: v.strictObject({}),
  schedule: v.strictObject({ intervalSec: v.pipe(v.number(), v.integer(), v.minValue(5), v.maxValue(3600)) }),
} as const satisfies Record<SetupStep, v.GenericSchema>
export type SetupStepInput<S extends SetupStep> = v.InferOutput<(typeof SetupStepInputSchemas)[S]>
