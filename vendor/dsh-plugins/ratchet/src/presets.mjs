/**
 * The two supported configurations (NX-23; QUALITY.md, "Two supported configurations"): the defaults, and the
 * preset `unattended`, a block of settings merged over a project's configuration (`ratchet init --preset`,
 * `ratchet config preset`). Beside them, the settings that are experimental: off by default, in no preset, and
 * named by `ratchet doctor` when set. This module is the one source of truth for all three.
 */
import { RatchetError } from './errors.mjs'

/**
 * @template T
 * @param {T} value
 * @returns {T} the value, with everything reachable from it frozen
 */
function freeze(value) {
  if (value !== null && typeof value === 'object') for (const key of Object.keys(value)) freeze(value[key])
  return Object.freeze(value)
}

/**
 * The presets by name. `unattended` is AUTONOMY.md's recommended unattended configuration, QUALITY.md's
 * recommended settings and FLOW.md's supported flow controls, corrected for what
 * the code does. It holds only values that differ from the defaults, and nothing only a project can choose: its
 * roles and runners (no runner fallbacks either), budgets, regression command and schedule, `notify.cmd`, areas,
 * stewardship's map, requirements. QUALITY.md gives the reason for every key.
 */
export const PRESETS = freeze({
  unattended: {
    authorization: { mode: 'project' },
    testFixes: { approval: 'reviewer' },
    limits: { onOutsideEdit: 'restore', onCrashLoop: 'hold-task', onStrayFiles: 'drop', onOutOfScope: 'restore' },
    project: { regression: { onForeign: 'set-aside' } },
    notify: { stallMinutes: 30 },
    commands: { inbox: 'on' },
    monitor: { failureFamilyKillAt: 3, jobAwareStall: true },
    plan: { auto: true, autoWhenEmpty: true, approval: 'contract-gate', readyTarget: 3, limits: { maxScopeGlobs: 6, maxGoalChars: 1300, maxAcceptance: 5 } },
    sizing: { review: 'first-dispatch' },
    brief: { layout: 'focused' },
    lint: { tasks: 'warn' },
    goalClaims: { mode: 'check' },
    requirementLinks: { mode: 'ask' },
    verification: { lateFindings: 'defer', observations: 'advise' },
    parallel: { pipeline: true },
    areas: { enforce: 'warn' },
    agentCommands: { contain: 'on' },
    plugin: { scopeGuard: true, afterPassCalls: 10, nudges: true },
    flaky: { mode: 'record' },
    tests: { fullSuiteCheck: 'warn' },
  },
})

/**
 * The keys of a preset that are one-way on a project with work on record (QUALITY.md, "Two supported
 * configurations"): once set, they leave
 * records behind that turning them back does not remove, and that an older release cannot read (`lateFindings:
 * "defer"` makes follow-up tasks of origin `verifier`; `flaky.mode: "record"` keeps flaky records). On a running
 * project they are taken one key at a time, last.
 */
export const ONE_WAY_KEYS = Object.freeze(['verification.lateFindings', 'flaky.mode'])

/**
 * A preset's block, to merge over a configuration.
 * @param {unknown} name
 * @returns {object} a mutable copy of the block
 * @throws {RatchetError} `E_USAGE_PRESET` naming the presets there are, for any other name
 */
export function presetBlock(name) {
  if (typeof name !== 'string' || !Object.hasOwn(PRESETS, name)) {
    const known = Object.keys(PRESETS).map((preset) => JSON.stringify(preset)).join(', ')
    throw new RatchetError('E_USAGE_PRESET', `there is no preset ${JSON.stringify(name)}; the presets are: ${known}`, { preset: name })
  }
  return structuredClone(PRESETS[name])
}

/**
 * The experimental settings (QUALITY.md, "Two supported configurations"): outside both supported
 * configurations, each for its reason.
 * `set` says whether a validated configuration sets it.
 */
const EXPERIMENTAL = Object.freeze([
  {
    key: 'reportGaps.reviewer',
    set: (config) => config.reportGaps.reviewer === true,
    why: "it puts a worker's own words in the reviewer's prompt, which otherwise carries nothing a worker wrote: DESIGN.md 7.4",
  },
  {
    key: 'jobs',
    set: (config) => Object.keys(config.jobs ?? {}).length > 0,
    why: "a job runs code from the integration tip, and its confinement protects writes only: it can read the user's files and reach the network",
  },
  {
    key: 'tests.brief.block',
    set: (config) => config.tests.brief.block !== 'off',
    why: 'its trial showed no gain from adding a tests block to the brief',
  },
  {
    key: 'verification.observations',
    set: (config) => config.verification.observations === 'block-on-high',
    why: '"block-on-high" is not proven by the supported preset trial, while "advise" is supported',
  },
  {
    key: 'project.budgets',
    set: (config) => config.project.budgets.length > 0,
    why: 'budgets are not covered by the supported preset trial',
  },
])

/**
 * The experimental settings a configuration sets, in a fixed order.
 * @param {object} config a validated configuration
 * @returns {{ key: string, why: string }[]}
 */
export function experimentalKeys(config) {
  return EXPERIMENTAL.filter((entry) => entry.set(config)).map(({ key, why }) => ({ key, why }))
}
