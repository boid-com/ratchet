/**
 * Areas (FLOW.md F3): named parts of the repository, one queue each. The planner cuts the repository into
 * areas once; every task names the area it works in; dispatch runs at most one try per area, so tasks in
 * different areas are independent by construction. The record is `areas.json` in the state directory,
 * sealed; absent, the project has no areas and nothing here changes anything.
 */
import { serializedPaths } from './append-only.mjs'
import { RatchetError } from './errors.mjs'
import { parseJson, readTextIfExists } from './fsx.mjs'
import { literalPrefix, matchAny, matchGlob, scopesOverlap, validateGlob } from './globs.mjs'

/** The area of what no area claims, and of the paths every area may need: it serializes. */
export const SHARED = 'shared'

/** An area's name (FLOW.md F3.1). */
export const AREA_NAME = /^[a-z0-9][a-z0-9._/-]{0,63}$/

/** Whether `areas.enforce` makes areas count (`warn` or `on`). */
export function areasOn(config) {
  return config.areas?.enforce === 'warn' || config.areas?.enforce === 'on'
}

/**
 * The record, or null when the project has none.
 * @param {object} ctx
 * @returns {{ areas: { name: string, paths: string[], note: string }[], shared: string[], revision: number, at: string, by: string } | null}
 */
export function loadAreas(ctx) {
  const file = ctx.paths.areas()
  const text = readTextIfExists(file)
  return text === null ? null : parseJson(text, file)
}

/**
 * The area a path belongs to: `shared` when a `shared` glob matches it, else the area one of whose globs
 * matches it, else `shared` (what no area claims serializes); null without a record.
 * @param {object | null} record
 * @param {string} path repository-relative
 * @returns {string | null}
 */
export function areaOfPath(record, path) {
  if (record === null) return null
  if (matchAny(record.shared, path)) return SHARED
  for (const area of record.areas) if (matchAny(area.paths, path)) return area.name
  return SHARED
}

/** A task's area, or null for a task that names none (unscoped). */
export function areaOfTask(task) {
  return task.area ?? null
}

/**
 * What is wrong with a proposed record (`area set`, the planner's proposal), as `{ path, message }`.
 * @param {unknown} input `{ areas: [{ name, paths, note? }], shared?: string[] }`
 * @returns {{ path: string, message: string }[]}
 */
export function areasProblems(input) {
  const problems = []
  const add = (path, message) => problems.push({ path, message })
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return [{ path: '', message: 'must be an object with "areas" and, optionally, "shared"' }]
  for (const key of Object.keys(input)) if (!['areas', 'shared', 'revision', 'at', 'by'].includes(key)) add(key, 'is not a key of an areas record')
  if (!Array.isArray(input.areas) || input.areas.length === 0) return [...problems, { path: 'areas', message: 'must be a non-empty list' }]
  const names = new Set()
  input.areas.forEach((area, i) => {
    const at = `areas[${i}]`
    if (area === null || typeof area !== 'object' || Array.isArray(area)) return add(at, 'must be an object { name, paths, note }')
    for (const key of Object.keys(area)) if (!['name', 'paths', 'note'].includes(key)) add(`${at}.${key}`, 'is not a key of an area')
    if (typeof area.name !== 'string' || !AREA_NAME.test(area.name)) add(`${at}.name`, `must match ${AREA_NAME}`)
    else if (area.name === SHARED) add(`${at}.name`, `"${SHARED}" is reserved for what no area claims`)
    else if (names.has(area.name)) add(`${at}.name`, `"${area.name}" is used twice`)
    else names.add(area.name)
    if (!Array.isArray(area.paths) || area.paths.length === 0) add(`${at}.paths`, 'must be a non-empty list of globs')
    else area.paths.forEach((glob, j) => { const why = validateGlob(glob); if (why !== null) add(`${at}.paths[${j}]`, why) })
    if (area.note !== undefined && typeof area.note !== 'string') add(`${at}.note`, 'must be a string')
  })
  if (input.shared !== undefined) {
    if (!Array.isArray(input.shared)) add('shared', 'must be a list of globs')
    else input.shared.forEach((glob, j) => { const why = validateGlob(glob); if (why !== null) add(`shared[${j}]`, why) })
  }
  if (problems.length > 0) return problems
  for (let i = 0; i < input.areas.length; i++) {
    for (let j = i + 1; j < input.areas.length; j++) {
      const [a, b] = [input.areas[i], input.areas[j]]
      if (scopesOverlap(a.paths, b.paths)) add(`areas[${j}].paths`, `overlaps area "${a.name}" (two areas must not claim the same path)`)
    }
  }
  return problems
}

/**
 * Whether a scope glob lies inside an area glob: the same glob; a literal path the area glob matches; or a
 * glob under the directory of an area glob `dir/**` that has no wildcard before it.
 */
function within(areaGlob, glob) {
  if (areaGlob === glob) return true
  if (!/[*?]/.test(glob)) return matchGlob(areaGlob, glob)
  if (!areaGlob.endsWith('/**')) return false
  const dir = areaGlob.slice(0, -2)
  return literalPrefix(areaGlob) === dir && literalPrefix(glob).startsWith(dir)
}

/**
 * Admission of a task's area (FLOW.md F3.3) against a record: what is wrong, and the scope the task gets
 * (an empty scope in an area other than `shared` takes the area's paths).
 * @param {object | null} record
 * @param {{ area?: string, scope: string[] }} task
 * @returns {{ problems: { path: string, reason: string }[], scope: string[], scopeFrom: 'area' | null }}
 */
export function admitArea(record, task) {
  const area = task.area ?? null
  const same = { scope: task.scope, scopeFrom: null }
  if (area === null) return { ...same, problems: [{ path: '', reason: 'names no area' }] }
  if (area === SHARED) return { ...same, problems: [] }
  if (record === null) return { ...same, problems: [{ path: '', reason: `area "${area}": the project has no areas` }] }
  const own = record.areas.find((entry) => entry.name === area)
  if (own === undefined) return { ...same, problems: [{ path: '', reason: `area "${area}" does not exist (${record.areas.map((entry) => entry.name).join(', ')}, ${SHARED})` }] }
  if (task.scope.length === 0) return { problems: [], scope: [...own.paths], scopeFrom: 'area' }
  const shared = record.shared ?? []
  const outside = task.scope.filter((glob) => !own.paths.some((areaGlob) => within(areaGlob, glob)) && !shared.includes(glob) && !(!/[*?]/.test(glob) && matchAny(shared, glob)))
  return { ...same, problems: outside.map((path) => ({ path, reason: `outside area ${area}` })) }
}

/**
 * The admission problems of a task's area as the contract gate words them (rule 1), only with
 * `areas.enforce: "on"`; under `warn` they are journaled instead (`task.area`), and with `off` none.
 * @param {object} ctx
 * @param {{ area?: string, scope: string[] }} task
 * @returns {string[]}
 */
export function areaAdmissionProblems(ctx, task) {
  if (ctx.config.areas?.enforce !== 'on') return []
  return admitArea(loadAreas(ctx), task).problems.map((p) => (p.path !== '' ? `scope: ${p.path} is ${p.reason}` : p.reason === 'names no area' ? 'area: the task names no area' : `area: ${p.reason}`))
}

/**
 * The area a scope lies in: the one area every glob of it lies inside, else `shared` (an empty scope, or one that
 * spans areas or reaches what no area claims). Used for the tasks of the supervisor's own roles.
 * @param {object} record
 * @param {readonly string[]} scope
 * @returns {string}
 */
export function areaOfScope(record, scope) {
  if (scope.length === 0) return SHARED
  const home = record.areas.find((area) => scope.every((glob) => area.paths.some((areaGlob) => within(areaGlob, glob))))
  return home === undefined ? SHARED : home.name
}

/**
 * The shared paths a task in an area names in its scope (they serialize between the tasks that name them).
 * @param {object | null} record
 * @param {{ area?: string, scope: string[] }} task
 * @returns {string[]}
 */
export function sharedPathsOf(record, task) {
  if (record === null || (task.area ?? null) === null || task.area === SHARED) return []
  const shared = record.shared ?? []
  return task.scope.filter((glob) => shared.includes(glob) || (!/[*?]/.test(glob) && matchAny(shared, glob)))
}

/**
 * Whether a task runs alone beside nothing else: one whose empty scope means "anything" (the batching rule of
 * section 6.2, which holds in an area too) and, with areas, a `shared` task.
 * @param {{ area?: string, scope: string[] }} task
 * @param {boolean} areas whether areas count (`areas.enforce` warn or on)
 */
export function runsAlone(task, areas) {
  return task.scope.length === 0 || (areas && task.area === SHARED)
}

/**
 * The areas a task's try may write in (FLOW.md F3.4): its own area, and every area one of its scope globs may
 * reach (under `warn` a scope may leave its area; a glob without a literal prefix, `**\/x`, reaches every
 * area). A task without an area reaches the areas its scope reaches.
 * @param {object | null} record
 * @param {{ area?: string, scope: string[] }} task
 * @returns {Set<string>}
 */
export function reachOf(record, task) {
  const reach = new Set()
  const own = task.area ?? null
  if (own !== null && own !== SHARED) reach.add(own)
  if (record === null) return reach
  const ownArea = record.areas.find((area) => area.name === own)
  for (const glob of task.scope) {
    if (ownArea !== undefined && ownArea.paths.some((areaGlob) => within(areaGlob, glob))) continue
    for (const area of record.areas) if (scopesOverlap([glob], area.paths)) reach.add(area.name)
  }
  return reach
}

/**
 * Why a task may not start beside the tries in flight (FLOW.md F3.4), or null when it may. Only with
 * `areas.enforce` `warn` or `on`; `inFlight` are the tasks whose tries are in flight (or chosen for the same
 * batch).
 * @param {object} ctx
 * @param {object | null} record
 * @param {{ id: string, area?: string, scope: string[] }} task
 * @param {readonly object[]} inFlight
 * @returns {{ reason: 'no-area' | 'shared' | 'area' | 'scope', area: string | null, by: string | null, detail: string | null } | null}
 */
export function areaWait(ctx, record, task, inFlight) {
  if (!areasOn(ctx.config)) return null
  const area = task.area ?? null
  if (ctx.config.areas.enforce === 'on') {
    const problems = admitArea(record, task).problems
    if (problems.length > 0) return { reason: 'no-area', area, by: null, detail: problems.map((p) => p.path || p.reason).join(', ') }
  }
  const others = inFlight.filter((other) => other.id !== task.id)
  if (others.length === 0) return null
  if (runsAlone(task, true)) return { reason: 'shared', area, by: others[0].id, detail: null }
  const reach = reachOf(record, task)
  const shared = sharedPathsOf(record, task)
  for (const other of others) {
    if (runsAlone(other, true)) return { reason: 'shared', area, by: other.id, detail: null }
    const common = [...reachOf(record, other)].find((name) => reach.has(name))
    if (common !== undefined) return { reason: 'area', area: common, by: other.id, detail: null }
    const held = shared.find((path) => sharedPathsOf(record, other).includes(path))
    if (held !== undefined) return { reason: 'shared', area, by: other.id, detail: held }
    // Whatever the areas say, two tries that may edit the same path never run together (a shared glob
    // spelled two ways, the remainder, areas that do not exist). Scopes inside two areas never overlap.
    if (scopesOverlap(task.scope, other.scope)) return { reason: 'scope', area, by: other.id, detail: null }
  }
  return null
}

/**
 * Why each eligible task that has not started waits (FLOW.md F3.1 `waits`), against the tasks whose tries
 * are in flight now: its area, a shared path or task, no area, a serialized path, or no room.
 * @param {object} ctx
 * @param {object[]} tasks every task of the ledger
 * @param {object[]} candidates the eligible tasks (`dispatchCandidates`), in dispatch order
 * @returns {{ taskId: string, reason: string, area: string | null, by: string | null, detail: string | null }[]}
 */
export function dispatchWaits(ctx, tasks, candidates) {
  if (!areasOn(ctx.config)) return []
  const record = loadAreas(ctx)
  const running = tasks.filter((task) => task.status === 'running')
  const { parallel } = ctx.config
  const room = parallel.pipeline === true ? parallel.inFlight : parallel.max
  const canEdit = (task, path) => task.scope.length === 0 || matchAny(task.scope, path)
  const waits = []
  for (const task of candidates) {
    const area = areaWait(ctx, record, task, running)
    if (area !== null) {
      waits.push({ taskId: task.id, ...area })
      continue
    }
    const path = serializedPaths(ctx.config).find((candidate) => canEdit(task, candidate) && running.some((other) => canEdit(other, candidate)))
    if (path !== undefined) {
      waits.push({ taskId: task.id, reason: 'serialized', area: task.area ?? null, by: running.find((other) => canEdit(other, path)).id, detail: path })
      continue
    }
    if (running.length >= room) waits.push({ taskId: task.id, reason: 'slot', area: task.area ?? null, by: null, detail: `${running.length} of ${room} in flight` })
  }
  return waits
}

/**
 * FLOW.md F3.1, a measure: the areas a conflict or a replay is between, the try's own and those of the work
 * accepted since the try started (the journal's `integrate.result` after its `attempt.start`). Null with areas
 * off, so the events are unchanged then.
 * @param {object} ctx
 * @param {{ taskId: string, attempt: number, areaOf: (taskId: string) => string | null }} options
 * @returns {{ own: string | null, others: (string | null)[] } | null}
 */
export function areasBetween(ctx, { taskId, attempt, areaOf }) {
  if (!areasOn(ctx.config)) return null
  const events = ctx.journal.read()
  let since = 0
  for (const event of events) if (event.type === 'attempt.start' && event.taskId === taskId && event.attempt === attempt) since = event.seq
  const others = []
  for (const event of events) {
    if (event.type !== 'integrate.result' || event.seq <= since || event.taskId === taskId) continue
    const area = areaOf(event.taskId)
    if (!others.includes(area)) others.push(area)
  }
  return { own: areaOf(taskId), others }
}

/**
 * Write a new record (sealed) and journal `area.changed`. The caller holds the lock.
 * @param {object} ctx
 * @param {{ areas: object[], shared?: string[] }} input
 * @param {{ by: string }} options
 * @returns {object} the record written
 * @throws {RatchetError} `E_USAGE_AREA` listing the problems; nothing is written
 */
export function setAreas(ctx, input, { by }) {
  const problems = areasProblems(input)
  if (problems.length > 0) {
    throw new RatchetError('E_USAGE_AREA', `invalid areas:\n${problems.map((p) => `  - ${p.path === '' ? '' : `${p.path}: `}${p.message}`).join('\n')}`, { problems })
  }
  const before = loadAreas(ctx)
  const record = {
    areas: input.areas.map((area) => ({ name: area.name, paths: [...area.paths], note: area.note ?? '' })),
    shared: [...(input.shared ?? [])],
    revision: (before?.revision ?? 0) + 1,
    at: ctx.clock.iso(),
    by,
  }
  ctx.integrity.writeJson(ctx.paths.areas(), record)
  ctx.journal.append('area.changed', { revision: record.revision, names: record.areas.map((area) => area.name), by })
  return record
}
