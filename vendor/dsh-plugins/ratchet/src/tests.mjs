/**
 * The test catalogue (FLOW.md F11): one derived record per test Ratchet knows of (a task's check or extra
 * check, a requirement's check, a target of a suite), with six derived tags, a ranking of the tests for a
 * change, and the plain files that hold it.
 *
 * Rules (docs/briefs/RATCHET-TEST-CATALOGUE-SPEC.md section 2): it never decides: nothing in acceptance, the
 * gates, review, integration or the batch reads it; a held-out check never reaches a worker; every field is
 * derived from the ledger, the configuration, Ratchet's own measurements and the repository, so deleting the
 * cache gives the same catalogue back; off by default.
 *
 * The cache `cache/tests/catalogue.json` is rebuilt whole whenever its fingerprint (`builtFrom`) differs from
 * the project's; the statistics it reads are kept by `test-runs.mjs`.
 */
import { statSync } from 'node:fs'
import { loadState } from './state.mjs'
import { loadTasks } from './ledger.mjs'
import { matchAny, matchGlob } from './globs.mjs'
import { DEFAULT_EXCLUDE } from './health.mjs'
import { readTextIfExists, sha256, writeAtomic } from './fsx.mjs'
import { readStats } from './test-runs.mjs'
import { REGRESSION_SUITE, WHOLE_SUITE, testId } from './test-ids.mjs'

export { REGRESSION_SUITE, WHOLE_SUITE, parseTestId, testId } from './test-ids.mjs'

/** The version of the catalogue file and of the documents the `tests` commands print. */
export const CATALOGUE_SCHEMA = 1
/** Runs below which stability is unknown. */
export const MIN_STABILITY_RUNS = 5
/** Strength classes: strong at or above, weak below. */
const STRONG = 0.8
const WEAK = 0.5
/** The order of the relations a test has to a path, best first. */
const RELATIONS = Object.freeze(['measured', 'selector', 'task-scope'])
/** Task statuses whose checks are no longer tests of the project. */
const GONE = Object.freeze(['rejected', 'superseded'])

/**
 * @param {object} config
 * @returns {boolean} whether `tests.catalogue` is on
 */
export function catalogueOn(config) {
  return config?.tests?.catalogue === 'on'
}

/**
 * The suites this release knows: `project.regression` as suite `regression`, its tier from its schedule.
 * @param {object} config
 * @returns {{ id: string, cmd: string, tier: 'try' | 'batch' }[]}
 */
export function suitesOf(config) {
  const { cmd, schedule } = config.project.regression
  // FLOW.md F11.7: with a selector the done gate runs the suite's targets a change can break, so they are
  // tried in the try as well as in the batch.
  const selected = (config.project.regression.select ?? null) !== null
  return typeof cmd === 'string' && cmd.trim() !== '' ? [{ id: REGRESSION_SUITE, cmd, tier: schedule === 'batched' && !selected ? 'batch' : 'try' }] : []
}

// ---------------------------------------------------------------------------------------------------------
// The six tags
// ---------------------------------------------------------------------------------------------------------

/**
 * `kind` and `needs`: the first `tests.kinds` rule whose glob matches the id, the target or the command.
 * @param {readonly { match: string, kind: string, needs?: string[] }[]} kinds
 * @param {{ id: string, target?: string | null, command?: string }} test
 * @returns {{ kind: string, needs: string[] }}
 */
export function kindOf(kinds, { id, target = null, command = '' }) {
  for (const rule of kinds) {
    if ([id, target, command].some((text) => typeof text === 'string' && text !== '' && matchGlob(rule.match, text))) {
      return { kind: rule.kind, needs: [...(rule.needs ?? [])].sort() }
    }
  }
  return { kind: 'unknown', needs: [] }
}

/**
 * `cost.class` from the typical duration.
 * @param {number | null} ms
 * @param {{ fastSec: number, slowSec: number }} cost `tests.cost`
 * @returns {'fast' | 'medium' | 'slow' | 'unknown'}
 */
export function costClass(ms, { fastSec, slowSec }) {
  if (!Number.isFinite(ms)) return 'unknown'
  if (ms <= fastSec * 1000) return 'fast'
  if (ms >= slowSec * 1000) return 'slow'
  return 'medium'
}

/**
 * `stability.class`: flaky when a fail-then-pass on the same commit is among its last `window` runs (or the
 * flaky ledger has an open record), unknown under `MIN_STABILITY_RUNS` runs, stable otherwise.
 * @param {{ runs?: number, recent?: string } | null | undefined} stat
 * @param {{ window: number }} stability `tests.stability`
 * @param {boolean} [ledgerFlaky] FL-8's ledger holds an open record for it
 * @returns {'stable' | 'flaky' | 'unknown'}
 */
export function stabilityClass(stat, { window }, ledgerFlaky = false) {
  if (ledgerFlaky) return 'flaky'
  if (!stat || !(stat.runs >= MIN_STABILITY_RUNS)) return 'unknown'
  return (stat.recent ?? '').slice(-window).includes('f') ? 'flaky' : 'stable'
}

/**
 * The strength class of a protection score.
 * @param {number | null} strength
 * @returns {'strong' | 'fair' | 'weak' | 'unknown'}
 */
export function strengthClass(strength) {
  if (!Number.isFinite(strength)) return 'unknown'
  if (strength >= STRONG) return 'strong'
  if (strength < WEAK) return 'weak'
  return 'fair'
}

// ---------------------------------------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------------------------------------

/**
 * The tests of the ledger and the configuration, before tags: id, what, command, tier, proves, origin,
 * hidden, and the task they belong to.
 * @param {object} config
 * @param {readonly object[]} tasks
 * @param {Record<string, object>} stats `tests` of the statistics
 * @returns {object[]} sorted by id
 */
function baseRecords(config, tasks, stats) {
  const records = []
  for (const task of tasks) {
    if (GONE.includes(task.status)) continue
    const proves = (task.requirements ?? []).map((requirement) => ({ requirement, statement: null }))
    records.push({ id: testId.check(task.id), what: 'check', command: task.check.cmd, tier: 'try', proves, origin: { by: task.origin ?? 'human', task: task.id }, hidden: false, firstSeen: task.createdAt ?? null })
    for (const extra of task.extraChecks ?? []) {
      // Section 7.4: a reviewer's adopted counterexample is held out from workers.
      records.push({ id: testId.check(task.id, extra.id), what: 'extra-check', command: extra.cmd, tier: 'try', proves, origin: { by: extra.origin, task: task.id }, hidden: extra.origin === 'verifier', firstSeen: task.createdAt ?? null })
    }
  }
  for (const [requirement, entry] of Object.entries(config.mission?.requirements ?? {})) {
    entry.checks.forEach((command, n) => {
      records.push({ id: testId.mission(requirement, n), what: 'mission-check', command, tier: 'batch', proves: [{ requirement, statement: null }], origin: { by: 'human', task: null }, hidden: false, firstSeen: null })
    })
  }
  for (const suite of suitesOf(config)) {
    const prefix = `suite:${suite.id}:`
    const forget = config.tests.results.forgetAfterRuns
    const seen = Object.keys(stats).filter((id) => id.startsWith(prefix) && id !== testId.suite(suite.id, WHOLE_SUITE) && !(stats[id].unseenFullRuns >= forget))
    const targets = seen.length > 0 ? seen.map((id) => id.slice(prefix.length)) : [WHOLE_SUITE]
    for (const target of targets) {
      records.push({ id: testId.suite(suite.id, target), what: 'suite-target', suite: suite.id, target, command: suite.cmd, tier: suite.tier, proves: [], origin: { by: 'human', task: null }, hidden: false, firstSeen: stats[testId.suite(suite.id, target)]?.firstRunAt ?? null })
    }
  }
  return records.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

/**
 * The paths each accepted task changed, for its checks' `task-scope` relations.
 * @param {object} ctx
 * @param {readonly object[]} tasks
 * @returns {Promise<Map<string, string[]>>}
 */
async function changedByTask(ctx, tasks) {
  const accepted = tasks.filter((task) => (task.status === 'accepted' || task.status === 'merged') && task.accepted?.base && task.accepted?.commit)
  const map = new Map()
  for (const task of accepted) {
    try {
      const changes = await ctx.git.diffTree(task.accepted.base, task.accepted.commit)
      map.set(task.id, changes.filter((change) => change.status !== 'D').map((change) => change.path).sort())
    } catch {
      // A commit that is gone (a rewritten history) gives no relation; nothing is guessed.
      map.set(task.id, [])
    }
  }
  return map
}

/**
 * Build the catalogue (FLOW.md F11.2) from the ledger, the configuration, the statistics, the protection
 * records and the repository. Deterministic: the same inputs give the same bytes.
 *
 * @param {object} ctx
 * @param {{ stats: { tests: Record<string, object> }, builtFrom: string, flaky?: Map<string, object> | null }} inputs
 * @returns {Promise<{ schema: number, builtFrom: string, tests: Record<string, object>, byPath: Record<string, string[]> }>}
 */
export async function buildCatalogue(ctx, { stats, builtFrom, flaky = null }) {
  const { config } = ctx
  const settings = config.tests
  const tasks = loadTasks(ctx)
  const state = loadState(ctx)
  const records = baseRecords(config, tasks, stats.tests)
  const byId = new Map(records.map((record) => [record.id, { ...record, protects: [] }]))

  const byTask = new Map()
  const byCommand = new Map()
  for (const record of byId.values()) {
    if (record.origin.task !== null) {
      if (!byTask.has(record.origin.task)) byTask.set(record.origin.task, [])
      byTask.get(record.origin.task).push(record)
    }
    // A measurement made with a suite's command measured the whole suite, not one of its targets.
    if (record.what === 'suite-target' && record.target !== WHOLE_SUITE) continue
    if (!byCommand.has(record.command)) byCommand.set(record.command, [])
    byCommand.get(record.command).push(record)
  }
  // task-scope: the checks of an accepted task guard the files it changed.
  for (const [taskId, paths] of await changedByTask(ctx, tasks)) {
    for (const record of byTask.get(taskId) ?? []) {
      for (const path of paths) record.protects.push({ path, by: 'task-scope', strength: null, measuredAt: null })
    }
  }
  // selector (FLOW.md F11.7): an entry of the selection map names the suite's targets a change to the files
  // its globs match can break; those targets protect the files of the tip it matches. A selector command
  // says nothing until it is asked about a change, so it makes no relation.
  const map = config.project.regression.select?.map
  if (Array.isArray(map) && typeof state.integration === 'string') {
    const files = (await ctx.git.listTree(state.integration)).filter((entry) => entry.type === 'blob').map((entry) => entry.path)
    for (const entry of map) {
      const paths = files.filter((path) => matchAny(entry.paths, path))
      for (const target of entry.targets) {
        const record = byId.get(testId.suite(REGRESSION_SUITE, target))
        if (record !== undefined) for (const path of paths) record.protects.push({ path, by: 'selector', strength: null, measuredAt: null })
      }
    }
  }
  // measured: a protection record (QUALITY.md Q5) says how many planted bugs in a file its checks caught.
  for (const [path, measured] of Object.entries(state.protection ?? {})) {
    if (!Number.isFinite(measured?.score)) continue
    for (const command of new Set(measured.checks ?? [])) {
      for (const record of byCommand.get(command) ?? []) record.protects.push({ path, by: 'measured', strength: measured.score, measuredAt: measured.commit ?? null })
    }
  }

  const tests = {}
  const byPath = {}
  for (const record of byId.values()) {
    const stat = stats.tests[record.id] ?? null
    const { kind, needs } = kindOf(settings.kinds, { id: record.id, target: record.target ?? null, command: record.command })
    const ms = Number.isFinite(stat?.msAvg) ? Math.round(stat.msAvg) : null
    const protects = record.protects.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : RELATIONS.indexOf(a.by) - RELATIONS.indexOf(b.by)))
    const best = protects.reduce((top, entry) => (Number.isFinite(entry.strength) && !(entry.strength <= top) ? entry.strength : top), null)
    tests[record.id] = {
      id: record.id,
      what: record.what,
      ...(record.suite === undefined ? {} : { suite: record.suite, target: record.target }),
      command: record.command,
      tier: record.tier,
      kind,
      needs,
      cost: { class: costClass(ms, settings.cost), ms, runs: stat?.runs ?? 0 },
      stability: { class: stabilityClass(stat, settings.stability, flaky?.has(record.id) === true), flaky: stat?.flaky ?? 0, lastFailAt: stat?.lastFailAt ?? null },
      strength: strengthClass(best),
      protects,
      proves: record.proves,
      origin: record.origin,
      hidden: record.hidden,
      firstSeen: record.firstSeen,
      lastRun: stat?.lastRunAt ?? null,
    }
    for (const { path } of protects) {
      byPath[path] ??= []
      if (!byPath[path].includes(record.id)) byPath[path].push(record.id)
    }
  }
  const sortedPaths = Object.fromEntries(Object.keys(byPath).sort().map((path) => [path, byPath[path].sort()]))
  return { schema: CATALOGUE_SCHEMA, builtFrom, tests, byPath: sortedPaths }
}

/**
 * The fingerprint of everything the catalogue depends on: the journal (every ledger change journals), the
 * configuration, the integration tip, the statistics file and the protection records.
 * @param {object} ctx
 * @returns {string}
 */
export function catalogueFingerprint(ctx) {
  const manifest = ctx.integrity.manifest()
  const state = loadState(ctx)
  let statsFile = null
  try {
    const stat = statSync(ctx.paths.testsStats())
    statsFile = [stat.size, Math.round(stat.mtimeMs)]
  } catch {
    statsFile = null
  }
  return sha256(JSON.stringify([CATALOGUE_SCHEMA, manifest.journal ?? null, manifest.files?.['config.json'] ?? null, state.integration ?? null, statsFile, state.protection ?? null]))
}

/**
 * The catalogue: the cache when its fingerprint is the project's, else built again and written (atomically:
 * a reader sees the old file or the new one).
 * @param {object} ctx
 * @param {{ flaky?: Map<string, object> | null, rebuild?: boolean }} [options]
 * @returns {Promise<object>}
 */
export async function loadCatalogue(ctx, { flaky = null, rebuild = false } = {}) {
  const builtFrom = catalogueFingerprint(ctx)
  if (!rebuild) {
    try {
      const cached = JSON.parse(readTextIfExists(ctx.paths.testsCatalogue()) ?? 'null')
      if (cached?.schema === CATALOGUE_SCHEMA && cached.builtFrom === builtFrom) return cached
    } catch {
      // A cache that cannot be read is built again.
    }
  }
  const catalogue = await buildCatalogue(ctx, { stats: readStats(ctx), builtFrom, flaky })
  writeAtomic(ctx.paths.testsCatalogue(), `${JSON.stringify(catalogue)}\n`)
  return catalogue
}

// ---------------------------------------------------------------------------------------------------------
// Ranking
// ---------------------------------------------------------------------------------------------------------

/**
 * The tests for a change (FLOW.md F11.4), best first. Pure.
 *
 * Candidates: every test with a relation to one of the paths (exact file, or a file inside a path given as a
 * directory), and every test that proves one of `requirements`. A worker never sees a hidden test. Order: proves
 * a requirement of the task; an exact file before one inside a directory; the best relation (measured, then
 * selector, then task-scope); strength descending with unknown between fair and weak; cost ascending with
 * unknown last; stable, unknown, then flaky; id.
 *
 * @param {object} catalogue
 * @param {object} query
 * @param {readonly string[]} query.paths
 * @param {readonly string[]} [query.requirements] the requirements of the task the change is for
 * @param {'worker' | 'planner' | 'reviewer' | 'operator'} [query.role]
 * @param {readonly string[] | null} [query.runnerHas] what the runner's sandbox has; null: anything
 * @returns {{ id: string, command: string, tier: string, kind: string, needs: string[], ms: number | null, stability: string, strength: string, why: string, group: 'now' | 'gate' | 'later', hidden: boolean }[]}
 */
export function rank(catalogue, { paths, requirements = [], role = 'operator', runnerHas = null }) {
  const wanted = paths.map((path) => path.replace(/\/+$/, ''))
  const found = new Map()
  const consider = (id, facts) => {
    const test = catalogue.tests[id]
    if (test === undefined || (role === 'worker' && test.hidden)) return
    const known = found.get(id) ?? { test, proves: false, exact: false, relation: RELATIONS.length, strength: null, path: null }
    if (facts.proves) known.proves = true
    if (facts.relation !== undefined) {
      const better = facts.exact && !known.exact ? true : facts.exact === known.exact && RELATIONS.indexOf(facts.relation) < known.relation
      if (better || known.path === null) {
        known.exact = facts.exact
        known.relation = RELATIONS.indexOf(facts.relation)
        known.path = facts.path
      }
      if (Number.isFinite(facts.strength) && !(facts.strength <= known.strength)) known.strength = facts.strength
    }
    found.set(id, known)
  }
  for (const [path, ids] of Object.entries(catalogue.byPath)) {
    const exact = wanted.includes(path)
    const inside = !exact && wanted.some((dir) => path.startsWith(`${dir}/`))
    if (!exact && !inside) continue
    for (const id of ids) {
      for (const entry of catalogue.tests[id]?.protects ?? []) {
        if (entry.path === path) consider(id, { exact, relation: entry.by, strength: entry.strength, path })
      }
    }
  }
  if (requirements.length > 0) {
    for (const test of Object.values(catalogue.tests)) {
      if (test.proves.some((entry) => requirements.includes(entry.requirement))) consider(test.id, { proves: true })
    }
  }
  // Unknown strength sorts below every fair one and above every weak one.
  const strengthKey = (strength) => (Number.isFinite(strength) ? strength : WEAK - 1e-9)
  const costKey = (test) => (Number.isFinite(test.cost.ms) ? test.cost.ms : Number.POSITIVE_INFINITY)
  const stabilityKey = { stable: 0, unknown: 1, flaky: 2 }
  const ordered = [...found.values()].sort((a, b) =>
    Number(b.proves) - Number(a.proves)
    || Number(b.exact) - Number(a.exact)
    || a.relation - b.relation
    || strengthKey(b.strength) - strengthKey(a.strength)
    || costKey(a.test) - costKey(b.test)
    || stabilityKey[a.test.stability.class] - stabilityKey[b.test.stability.class]
    || (a.test.id < b.test.id ? -1 : 1))
  return ordered.map(({ test, proves, path }) => {
    const runnable = runnerHas === null || test.needs.every((need) => runnerHas.includes(need))
    const proved = proves ? test.proves.find((entry) => requirements.includes(entry.requirement)) : null
    return {
      id: test.id,
      command: test.command,
      tier: test.tier,
      kind: test.kind,
      needs: test.needs,
      ms: test.cost.ms,
      stability: test.stability.class,
      strength: test.strength,
      why: proved ? `proves ${proved.requirement}${proved.statement === null ? '' : `, statement ${proved.statement}`}` : `protects ${path}`,
      group: test.tier !== 'try' ? 'later' : runnable ? 'now' : 'gate',
      hidden: test.hidden,
    }
  })
}

/**
 * The source files of the integration tip that no test protects (`health.include` and `exclude` decide what
 * is source), sorted.
 */
export async function unprotectedPaths(ctx, catalogue) {
  const tip = loadState(ctx).integration
  if (tip === null) return []
  const { include, exclude } = ctx.config.health
  const notSource = [...DEFAULT_EXCLUDE, ...exclude, ...ctx.config.project.protected]
  return (await ctx.git.listTree(tip))
    .filter((entry) => entry.type === 'blob' && matchAny(include, entry.path) && !matchAny(notSource, entry.path) && !Object.hasOwn(catalogue.byPath, entry.path))
    .map((entry) => entry.path)
    .sort()
}
