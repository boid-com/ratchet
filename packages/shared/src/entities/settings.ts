/**
 * Settings and versions (PRODUCT SET-1…3, UX §5.9; research 04 F12, F27; research 02 §7.6). Owned by lane G.
 *
 * The settings the interface may change are lane D's allow-list (`CONFIG_KEYS`); each change is one
 * `config.set` command. This file says how each one is edited (its kind and Ratchet's own bounds,
 * `config.mjs`), and the shape of `GET /api/projects/:p/settings`: every field with its value, who changed
 * it last and whether a cycle has read it yet, the observed distribution next to a time limit, the runners
 * with their secrets replaced, and the three Ratchet releases that touch the project.
 */
import * as v from 'valibot'
import { CAPABILITY_NAMES, type CapabilityName, CONFIG_KEYS, type ConfigKey } from './commands.ts'

/** How a setting is edited and shown. `choice`: one of a few words Ratchet knows (`choices`). */
export const SETTING_KINDS = ['seconds', 'minutes', 'count', 'usd', 'switch', 'runner', 'runners', 'choice'] as const
export type SettingKind = (typeof SETTING_KINDS)[number]

/**
 * The sections of the Settings page, in page order. `trouble`: what the run does when something goes wrong
 * (RS-3); `telling`: whether and how often anybody is told (RS-3, S10).
 */
export const SETTING_GROUPS = ['time', 'parallel', 'planning', 'trouble', 'telling', 'budget', 'roles'] as const
export type SettingGroup = (typeof SETTING_GROUPS)[number]

export interface SettingSpec {
  group: SettingGroup
  kind: SettingKind
  /** Ratchet's default (`config.mjs` DEFAULTS, release da327fb; the vendored copy for the RS-3 options). */
  fallback: unknown
  /** Ratchet's bounds (`config.mjs` validation); numbers only. */
  min?: number
  max?: number
  /** The value must be a whole number. */
  integer?: boolean
  /** The words Ratchet accepts, for a `choice`. */
  choices?: readonly string[]
  /**
   * The capability of the Ratchet that knows this option (RS-3). Ratchet refuses a configuration with a key it
   * does not know, so the option is changed only where both the commands' and the cycles' releases have it.
   */
  capability?: CapabilityName
}

/** Every editable setting, in the order the page shows them. */
export const SETTING_SPECS: Readonly<Record<ConfigKey, SettingSpec>> = {
  'limits.attemptSeconds': { group: 'time', kind: 'seconds', fallback: 2700, min: 1, integer: true },
  'tick.maxSeconds': { group: 'time', kind: 'seconds', fallback: 3300, min: 1, integer: true },
  'tick.maxAttempts': { group: 'time', kind: 'count', fallback: 4, min: 1, integer: true },
  'manager.intervalMinutes': { group: 'time', kind: 'minutes', fallback: 60, min: 1 },
  'parallel.max': { group: 'parallel', kind: 'count', fallback: 1, min: 1, max: 3, integer: true },
  'parallel.inFlight': { group: 'parallel', kind: 'count', fallback: 3, min: 1, max: 6, integer: true },
  'plan.auto': { group: 'planning', kind: 'switch', fallback: false },
  'plan.readyTarget': { group: 'planning', kind: 'count', fallback: 0, min: 0, max: 10, integer: true },
  'plan.maxPending': { group: 'planning', kind: 'count', fallback: 10, min: 1, max: 100, integer: true },
  'budget.frontier.maxCallsPerDay': { group: 'budget', kind: 'count', fallback: 40, min: 0, integer: true },
  'budget.frontier.maxUsdPerDay': { group: 'budget', kind: 'usd', fallback: 20, min: 0 },
  'roles.worker': { group: 'roles', kind: 'runners', fallback: [] },
  'roles.planner': { group: 'roles', kind: 'runner', fallback: null },
  'roles.manager': { group: 'roles', kind: 'runner', fallback: null },
  'roles.coach': { group: 'roles', kind: 'runner', fallback: null },
  'roles.auditor': { group: 'roles', kind: 'runner', fallback: null },
  // RS-3: FL-12 to FL-17 (FLOW.md F12 to F17), with Ratchet's defaults and bounds.
  'plan.maxRefusedPlans': {
    group: 'planning',
    kind: 'count',
    fallback: 3,
    min: 1,
    max: 10,
    integer: true,
    capability: 'plan.refusals',
  },
  'goalClaims.mode': {
    group: 'planning',
    kind: 'choice',
    fallback: 'off',
    choices: ['off', 'check'],
    capability: 'plan.claims',
  },
  'requirementLinks.mode': {
    group: 'planning',
    kind: 'choice',
    fallback: 'off',
    choices: ['off', 'ask'],
    capability: 'requirements.links',
  },
  'limits.onOutsideEdit': {
    group: 'trouble',
    kind: 'choice',
    fallback: 'halt',
    choices: ['halt', 'restore'],
    capability: 'records.restore',
  },
  'limits.onCrashLoop': {
    group: 'trouble',
    kind: 'choice',
    fallback: 'halt',
    choices: ['halt', 'hold-task'],
    capability: 'crash.hold-task',
  },
  'project.regression.onForeign': {
    group: 'trouble',
    kind: 'choice',
    fallback: 'hold',
    choices: ['hold', 'set-aside'],
    capability: 'batch.set-aside',
  },
  'agentCommands.contain': {
    group: 'trouble',
    kind: 'choice',
    fallback: 'off',
    choices: ['off', 'on'],
    capability: 'agents.contained',
  },
  // FLOW.md F17.4: the halt's repeated report and the stall came with FL-17, whose release reports records.restore.
  'notify.haltRepeatMinutes': {
    group: 'telling',
    kind: 'minutes',
    fallback: 30,
    min: 0,
    max: 1440,
    integer: true,
    capability: 'records.restore',
  },
  'notify.stallMinutes': {
    group: 'telling',
    kind: 'minutes',
    fallback: 0,
    min: 0,
    max: 1440,
    integer: true,
    capability: 'records.restore',
  },
}

/** Why a value cannot be sent for a setting, or null when it can. Ratchet checks again and has the last word. */
export function settingProblem(key: ConfigKey, value: unknown, runners: readonly string[]): string | null {
  const spec = SETTING_SPECS[key]
  switch (spec.kind) {
    case 'switch':
      return typeof value === 'boolean' ? null : 'Choose on or off.'
    case 'choice':
      return typeof value === 'string' && (spec.choices ?? []).includes(value) ? null : 'Choose one of the options.'
    case 'runner':
      if (value === null) return null
      return typeof value === 'string' && runners.includes(value) ? null : 'Choose one of the runners below.'
    case 'runners':
      if (!Array.isArray(value) || value.length === 0) return 'Choose at least one runner.'
      return value.every((name) => typeof name === 'string' && runners.includes(name))
        ? null
        : 'Choose runners from the list below.'
    default: {
      if (typeof value !== 'number' || !Number.isFinite(value)) return 'Enter a number.'
      if (spec.integer === true && !Number.isInteger(value)) return 'Enter a whole number.'
      if (spec.min !== undefined && value < spec.min) return `The smallest value Ratchet accepts is ${spec.min}.`
      if (spec.max !== undefined && value > spec.max) return `The largest value Ratchet accepts is ${spec.max}.`
      return null
    }
  }
}

// ---------------------------------------------------------------------------------------------
// GET /api/projects/:p/settings
// ---------------------------------------------------------------------------------------------

/** What was observed against a time limit (F27): durations in seconds, with a histogram. */
export const LimitDistributionSchema = v.strictObject({
  /**
   * `try`: the worker's time on one try (`attempt.end` ms); `cycle`: a cycle that started work; `review`:
   * one independent review (`verify.result` ms); `suite`: one run of the full suite, timed by this server.
   */
  what: v.picklist(['try', 'cycle', 'review', 'suite']),
  count: v.number(),
  p50: v.number(),
  p90: v.number(),
  max: v.number(),
  /** How many of them reached the limit in force now. */
  atLimit: v.number(),
  /** Bucket edges in seconds (`edges.length === counts.length + 1`). */
  edges: v.array(v.number()),
  counts: v.array(v.number()),
})
export type LimitDistribution = v.InferOutput<typeof LimitDistributionSchema>

export const SettingChangeSchema = v.strictObject({
  at: v.string(),
  /** The actor Ratchet recorded; null when it recorded none. */
  by: v.nullable(v.string()),
  journalSeq: v.number(),
  /** The whole configuration was replaced from a file (`config set --file`), not this key alone. */
  fromFile: v.boolean(),
})
export type SettingChange = v.InferOutput<typeof SettingChangeSchema>

export const SettingFieldSchema = v.strictObject({
  key: v.picklist(CONFIG_KEYS),
  /** The value in `config.json` (what the next cycle uses), or Ratchet's default when the file has none. */
  value: v.unknown(),
  isDefault: v.boolean(),
  /** The newest change of this key the journal still holds. */
  lastChange: v.nullable(SettingChangeSchema),
  /** Changed after the newest cycle started: a cycle running now keeps the old value (F12). */
  pending: v.boolean(),
  observed: v.nullable(LimitDistributionSchema),
  /**
   * RS-3: the capability this option needs that the Ratchet running the project's cycles is known to lack (the
   * original release `da327fb`, which reports none); null when it has it or none is needed. Where the release is
   * not known, the change is checked when it is sent.
   */
  missing: v.nullable(v.picklist(CAPABILITY_NAMES)),
})
export type SettingField = v.InferOutput<typeof SettingFieldSchema>

/**
 * Time limits shown but not changed here (F27): they bound what a check or the run monitor may do, so lane
 * D's allow-list leaves them to `ratchet config set`. Each is shown with what was observed where Ratchet's
 * journal says.
 */
export const READONLY_LIMITS = [
  'verification.timeoutSec',
  'project.regression.timeoutSec',
  'monitor.stallSeconds',
  'monitor.silenceSeconds',
] as const
export type ReadonlyLimit = (typeof READONLY_LIMITS)[number]

export const OtherLimitSchema = v.strictObject({
  key: v.picklist(READONLY_LIMITS),
  seconds: v.number(),
  observed: v.nullable(LimitDistributionSchema),
  /**
   * For the run monitor's limits (stall, silence): the tries it stopped for that reason in the journal read here,
   * with the newest. There is no duration to draw: the journal records a stop, not how long a worker was quiet.
   */
  stopped: v.nullable(
    v.strictObject({
      count: v.number(),
      last: v.nullable(v.strictObject({ taskId: v.string(), attempt: v.number(), at: v.string() })),
    }),
  ),
  /**
   * For the full suite's limit: since when this server has timed the runs it saw end (its history of the
   * project starts then; Ratchet records no length for a baseline or batched run). Null when it keeps no
   * history of the project, and for the other limits.
   */
  timedSince: v.nullable(v.string()),
})
export type OtherLimit = v.InferOutput<typeof OtherLimitSchema>

/** A runner definition as the browser may see it (SET-2): every environment value replaced. */
export const RunnerViewSchema = v.strictObject({
  name: v.string(),
  preset: v.nullable(v.string()),
  format: v.nullable(v.string()),
  model: v.nullable(v.string()),
  where: v.nullable(v.string()),
  frontier: v.boolean(),
  /** The command line with secrets replaced. */
  argv: v.array(v.string()),
  /** Environment variable names; their values are never sent. */
  env: v.array(v.string()),
  /** The roles that use it (`worker`, `planner`, `verifier`, …). */
  usedBy: v.array(v.string()),
})
export type RunnerView = v.InferOutput<typeof RunnerViewSchema>

/**
 * One of the Ratchet releases that touch a project (research 02 §7.6). `registered`: the entry registered for the
 * project's commands when the schedule runs another, so it is not used (ruling 41 (4)); absent otherwise.
 */
export const ReleaseRefSchema = v.strictObject({
  role: v.picklist(['schedule', 'commands', 'registered', 'worker-plugin']),
  /** The release directory or entry point; null when there is none. */
  path: v.nullable(v.string()),
  /** The 40-hex commit, from `version --json` or the release directory's name; null when unknown. */
  commit: v.nullable(v.string()),
  /** This repository's vendored copy (the release plus Ratchet UI's core changes). */
  vendored: v.boolean(),
})
export type ReleaseRef = v.InferOutput<typeof ReleaseRefSchema>

/**
 * Releases that differ where they should agree (SET-3):
 * - `registered`: another Ratchet is registered for the project's commands than its schedule runs; the schedule's
 *   runs every command, so the registered one is not used (ruling 41 (4); commands never run with another release
 *   than the cycles);
 * - `worker-plugin`: workers load Ratchet's plugin from another release than the schedule runs.
 */
export const RELEASE_MISMATCHES = ['registered', 'worker-plugin'] as const
export type ReleaseMismatch = (typeof RELEASE_MISMATCHES)[number]

export const SettingsViewSchema = v.strictObject({
  fields: v.array(SettingFieldSchema),
  otherLimits: v.array(OtherLimitSchema),
  runners: v.array(RunnerViewSchema),
  releases: v.array(ReleaseRefSchema),
  /** Where the releases differ from the schedule's; empty when they agree or a commit is unknown. */
  mismatches: v.array(v.picklist(RELEASE_MISMATCHES)),
  scheduleUnit: v.nullable(v.string()),
  /** Why `config.json` could not be read (Ratchet's defaults are shown instead). */
  configProblem: v.nullable(v.string()),
  /**
   * When this server holds only the newest part of the journal: the time of the oldest entry it holds, from
   * which "changed by" and the observed times are counted. Null when it holds the whole journal.
   */
  journalFrom: v.nullable(v.string()),
  /** What the cloud model budget has used on Ratchet's budget day (`state.json`), beside its two limits (SET-1). */
  budgetToday: v.nullable(v.strictObject({ day: v.nullable(v.string()), calls: v.number(), usd: v.number() })),
  /** RS-3, S10: whether `notify.cmd` is set. Its text never leaves the server: it may hold a secret. */
  notify: v.strictObject({ configured: v.boolean() }),
})
export type SettingsView = v.InferOutput<typeof SettingsViewSchema>
