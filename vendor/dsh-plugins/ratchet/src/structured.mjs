/**
 * Structured output of the planner, verifier and auditor (DESIGN.md section 8.3).
 *
 * The supervisor reads `<RATCHET_OUT_DIR>/<name>.json` (`plan`, `verdict`, `audit`, and the outputs of
 * sections 7.8 and 7.9: `sizing`, `checkreview`, `testfix`, `testfix-review`). Only if that file is
 * missing does it take the last fenced ```json block of the runner's final text. If what it found does
 * not parse, or the object does not have the shape of its section, the result is `undetermined`, which
 * is never treated as a pass. Unknown fields are ignored.
 *
 * Two kinds of problem are told apart:
 *
 * - The object does not have the documented shape (a missing required field, a wrong type, a value
 *   outside its set): the whole result is `undetermined`.
 * - A path the agent supplied breaks the rule of section 3 (a counterexample's `files` key, a planned
 *   task's `contractFiles` entry, an audit `file` evidence path): that item fails validation. It stays
 *   in the result with `valid: false` and the reason, and the rest of the object is used.
 */
import { isObject } from './records.mjs'
import { join } from 'node:path'
import { isRatchetError } from './errors.mjs'
import { fileType, isTempName, readFileLimited } from './fsx.mjs'

/**
 * The structured outputs: `plan`, `sizing`, `checkreview` and `testfix` (planner runner), `verdict` and
 * `testfix-review` (verifier runner), `audit` (auditor), `coach` (coach, section 6.5).
 */
export const STRUCTURED_NAMES = Object.freeze(['plan', 'verdict', 'audit', 'sizing', 'checkreview', 'testfix', 'testfix-review', 'coach', 'manager', 'discovery'])
/** Outputs of the flow packages (FLOW.md), read like the others: `requirements` (F4.6), `confirm` (F6.3). */
export const FLOW_STRUCTURED_NAMES = Object.freeze(['requirements', 'confirm'])

/** FLOW.md F6.2: an observation's severities and kinds of evidence, and the bounds of its text and of a reading. */
export const OBSERVATION_SEVERITIES = Object.freeze(['low', 'medium', 'high'])
export const EVIDENCE_KINDS = Object.freeze(['measurement', 'reading', 'look'])
export const MAX_OBSERVATION_CHARS = 4000
export const MAX_READING_LINES = 200

/** The most check problems a review may report, and files a problem or a test fix may name (section 7.9). */
export const MAX_CHECK_PROBLEMS = 10
export const MAX_TEST_FIX_FILES = 50

/** Largest structured output file that is read; a larger one is `undetermined`. */
export const MAX_STRUCTURED_BYTES = 4 * 1024 * 1024

/** Longest segment of an agent-supplied path, in UTF-8 bytes: NAME_MAX of macOS and Linux. */
export const MAX_AGENT_SEGMENT_BYTES = 255

/**
 * Longest agent-supplied path, in UTF-8 bytes. Half of PATH_MAX on macOS (1024), so the path still fits
 * once it is joined to the checkout or the `heldout/` directory it is written into.
 */
export const MAX_AGENT_PATH_BYTES = 512

/**
 * Why a path supplied by an agent is not acceptable, or null (section 3, "Agent-supplied paths"). The
 * path must be relative, normalized (no empty, `.` or `..` segment, `/` as the only separator), not
 * `.git` or under a `.git` directory, and, when `checkout` is given, no component of it that exists
 * there may be a symbolic link.
 *
 * It must also be something the supervisor can write wherever it later puts the file (its gate and
 * reproduction checkouts, `heldout/`): no control character (the rule `ledger.repoPathProblem` applies
 * when held-out files are written), valid Unicode, no segment longer than `MAX_AGENT_SEGMENT_BYTES`, at
 * most `MAX_AGENT_PATH_BYTES` in all, no segment named like the supervisor's own temporary files (which
 * listings of `heldout/` skip), and, with a checkout, a path the operating system can look up there.
 *
 * Never throws: a path that cannot be looked up is a reason like any other.
 *
 * @param {unknown} path a repository-relative POSIX path
 * @param {{ checkout?: string | null }} [options] the directory the path is resolved in; without it only
 *   the text of the path is checked
 * @returns {string | null} the reason, or null when the path is acceptable
 */
export function agentPathProblem(path, { checkout = null } = {}) {
  if (typeof path !== 'string' || path === '') return 'a path must be a non-empty string'
  if (path.includes('\0')) return 'the path contains a NUL character'
  if (/[\x01-\x1f\x7f]/.test(path)) return 'the path contains a control character'
  if (!path.isWellFormed()) return 'the path is not valid Unicode (it contains an unpaired surrogate)'
  if (path.includes('\\')) return 'the path contains a backslash (use "/" between segments)'
  if (path.startsWith('/')) return 'the path must be relative'
  const segments = path.split('/')
  if (segments.includes('..')) return 'the path contains a ".." segment'
  if (segments.includes('') || segments.includes('.')) return 'the path is not normalized'
  if (segments.some((segment) => segment.toLowerCase() === '.git')) return 'the path is under .git/'
  if (Buffer.byteLength(path) > MAX_AGENT_PATH_BYTES) return `the path is longer than ${MAX_AGENT_PATH_BYTES} bytes`
  if (segments.some((segment) => Buffer.byteLength(segment) > MAX_AGENT_SEGMENT_BYTES)) return `a segment of the path is longer than ${MAX_AGENT_SEGMENT_BYTES} bytes`
  if (segments.some((segment) => isTempName(segment))) return 'a segment of the path is named like one of the supervisor\'s temporary files'
  if (checkout === null) return null
  try {
    let current = checkout
    for (const segment of segments) {
      current = join(current, segment)
      const type = fileType(current)
      if (type === 'symlink') return 'the path passes through a symbolic link'
      if (type !== 'dir') break
    }
    // The walk stops at the first segment that does not exist; the whole path must still be one the
    // operating system accepts (PATH_MAX counts the checkout too).
    fileType(join(checkout, ...segments))
  } catch (error) {
    return `the path cannot be looked up in the checkout (${error?.code ?? error?.message ?? String(error)})`
  }
  return null
}

/**
 * The content of the last fenced ```json block of a text, or null when the text has none. A fence is a
 * line of three or more backticks; the block's info string must start with `json` (any letter case). A
 * block that is never closed runs to the end of the text. Blocks of other languages are skipped whole,
 * so a ```json line inside one does not count.
 *
 * @param {unknown} text the runner's final text
 * @returns {string | null} the text between the fences (not parsed)
 */
export function lastJsonBlock(text) {
  if (typeof text !== 'string' || text === '') return null
  let open = null
  let last = null
  for (const raw of text.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    if (open === null) {
      const fence = /^[ \t]*(`{3,})([^`]*)$/.exec(line)
      if (fence) open = { ticks: fence[1].length, json: /^json$/i.test(fence[2].trim().split(/\s+/)[0]), body: [] }
      continue
    }
    const close = /^[ \t]*(`{3,})[ \t]*$/.exec(line)
    if (close && close[1].length >= open.ticks) {
      if (open.json) last = open.body.join('\n')
      open = null
    } else {
      open.body.push(line)
    }
  }
  if (open !== null && open.json) last = open.body.join('\n')
  return last
}

/**
 * Collects the shape problems of one object. Every check returns whether the value passed and records
 * `<where>: <what is wrong>` when it did not.
 * @returns {{ problems: string[], fail(where: string, message: string): false,
 *   string(value: unknown, where: string, options?: { nonEmpty?: boolean }): boolean,
 *   strings(value: unknown, where: string, options?: { nonEmpty?: boolean }): boolean,
 *   oneOf(value: unknown, where: string, choices: string[]): boolean, positive(value: unknown, where: string): boolean }}
 */
function createChecker() {
  const problems = []
  const fail = (where, message) => {
    problems.push(`${where}: ${message}`)
    return false
  }
  return {
    problems,
    fail,
    string(value, where, { nonEmpty = false } = {}) {
      if (typeof value !== 'string') return fail(where, 'must be a string')
      if (nonEmpty && value.trim() === '') return fail(where, 'must not be empty')
      return true
    },
    strings(value, where, { nonEmpty = false } = {}) {
      if (!Array.isArray(value)) return fail(where, 'must be an array of strings')
      let ok = true
      value.forEach((item, index) => {
        if (!this.string(item, `${where}[${index}]`, { nonEmpty })) ok = false
      })
      return ok
    },
    oneOf(value, where, choices) {
      if (choices.includes(value)) return true
      return fail(where, `must be one of ${choices.map((choice) => JSON.stringify(choice)).join(', ')}`)
    },
    positive(value, where) {
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) return true
      return fail(where, 'must be a number greater than 0')
    },
  }
}

/**
 * A field that may be absent: `undefined` and `null` both mean "not given".
 * @param {unknown} value
 * @returns {boolean}
 */
function given(value) {
  return value !== undefined && value !== null
}

/**
 * Section 7.4:
 * `{ verdict: "pass" | "fail", counterexamples: [{ title, acceptance, cmd, timeoutSec, files? }], ambiguities: [] }`.
 * Required: `verdict`; in a counterexample `acceptance`, `cmd` and `timeoutSec`. `counterexamples` and
 * `ambiguities` default to empty, `title` to an empty string, `files` to none.
 */
function validateVerdict(raw, check, { checkout, acceptanceCount }) {
  check.oneOf(raw.verdict, 'verdict', ['pass', 'fail'])
  const counterexamples = []
  if (given(raw.counterexamples) && !Array.isArray(raw.counterexamples)) check.fail('counterexamples', 'must be an array')
  for (const [index, item] of (Array.isArray(raw.counterexamples) ? raw.counterexamples : []).entries()) {
    const where = `counterexamples[${index}]`
    if (!isObject(item)) {
      check.fail(where, 'must be an object')
      continue
    }
    if (given(item.title)) check.string(item.title, `${where}.title`)
    if (!Number.isInteger(item.acceptance) || item.acceptance < 0) {
      check.fail(`${where}.acceptance`, 'must be an index into the acceptance statements (an integer, 0 or greater)')
    } else if (acceptanceCount !== null && item.acceptance >= acceptanceCount) {
      check.fail(`${where}.acceptance`, `is ${item.acceptance}, but the task has ${acceptanceCount} acceptance statement${acceptanceCount === 1 ? '' : 's'}`)
    }
    check.string(item.cmd, `${where}.cmd`, { nonEmpty: true })
    check.positive(item.timeoutSec, `${where}.timeoutSec`)
    const files = {}
    const problems = []
    if (given(item.files)) {
      if (!isObject(item.files)) {
        check.fail(`${where}.files`, 'must be an object of path: content pairs')
      } else {
        for (const path of Object.keys(item.files)) {
          if (!check.string(item.files[path], `${where}.files[${JSON.stringify(path)}]`)) continue
          files[path] = item.files[path]
          const why = agentPathProblem(path, { checkout })
          if (why !== null) problems.push(`files ${JSON.stringify(path)}: ${why}`)
        }
      }
    }
    counterexamples.push({
      index,
      title: typeof item.title === 'string' ? item.title : '',
      acceptance: item.acceptance,
      cmd: item.cmd,
      timeoutSec: item.timeoutSec,
      files,
      valid: problems.length === 0,
      problems,
    })
  }
  if (given(raw.ambiguities)) check.strings(raw.ambiguities, 'ambiguities')
  return {
    verdict: raw.verdict,
    counterexamples,
    ambiguities: Array.isArray(raw.ambiguities) ? [...raw.ambiguities] : [],
    // FLOW.md F6.2: only a verdict that has the list carries it, so one without parses exactly as before.
    ...(Array.isArray(raw.observations) ? { observations: raw.observations.map((item, index) => validateObservation(item, index, checkout)) } : {}),
  }
}

/**
 * FLOW.md F6.2: one observation of a verdict. Read leniently: a problem marks the observation itself
 * `valid: false` and never makes the verdict undetermined, so a verdict parses exactly as it did before
 * observations existed, whatever they hold.
 * @param {unknown} item
 * @param {number} index
 * @param {string | null} checkout where a reading's or a measurement file's path is resolved
 * @returns {{ index: number, title: string, statement: string, severity: string | null, evidence: object | null,
 *   valid: boolean, problems: string[] }}
 */
function validateObservation(item, index, checkout) {
  const check = createChecker()
  const where = `observations[${index}]`
  const value = isObject(item) ? item : {}
  if (!isObject(item)) check.fail(where, 'must be an object')
  if (given(value.title)) check.string(value.title, `${where}.title`)
  if (check.string(value.statement, `${where}.statement`, { nonEmpty: true }) && value.statement.length > MAX_OBSERVATION_CHARS) {
    check.fail(`${where}.statement`, `is longer than ${MAX_OBSERVATION_CHARS} characters`)
  }
  check.oneOf(value.severity, `${where}.severity`, OBSERVATION_SEVERITIES)
  const evidence = observationEvidence(value.evidence, `${where}.evidence`, check, checkout)
  return {
    index,
    title: typeof value.title === 'string' ? value.title : '',
    statement: typeof value.statement === 'string' ? value.statement : '',
    severity: OBSERVATION_SEVERITIES.includes(value.severity) ? value.severity : null,
    evidence,
    valid: check.problems.length === 0,
    problems: check.problems,
  }
}

/**
 * The evidence of an observation, normalized: a measurement, a reading or a look (FLOW.md F6.2).
 * @param {unknown} raw
 * @param {string} where
 * @param {ReturnType<typeof createChecker>} check
 * @param {string | null} checkout
 * @returns {object | null} null when it is not an object of a known kind
 */
function observationEvidence(raw, where, check, checkout) {
  if (!isObject(raw)) {
    check.fail(where, 'must be an object with a "kind"')
    return null
  }
  if (!check.oneOf(raw.kind, `${where}.kind`, EVIDENCE_KINDS)) return null
  if (raw.kind === 'measurement') {
    check.string(raw.cmd, `${where}.cmd`, { nonEmpty: true })
    check.positive(raw.timeoutSec, `${where}.timeoutSec`)
    const files = {}
    if (given(raw.files)) {
      if (!isObject(raw.files)) check.fail(`${where}.files`, 'must be an object of path: content pairs')
      else {
        for (const path of Object.keys(raw.files)) {
          if (!check.string(raw.files[path], `${where}.files[${JSON.stringify(path)}]`)) continue
          const why = agentPathProblem(path, { checkout })
          if (why !== null) check.fail(`${where}.files[${JSON.stringify(path)}]`, why)
          else files[path] = raw.files[path]
        }
      }
    }
    const limit = given(raw.limit) ? raw.limit : null
    if (limit !== null && (typeof limit !== 'number' || !Number.isFinite(limit))) check.fail(`${where}.limit`, 'must be a number')
    if (limit !== null) check.oneOf(raw.worse, `${where}.worse`, ['above', 'below'])
    if (given(raw.unit)) check.string(raw.unit, `${where}.unit`)
    return {
      kind: 'measurement',
      cmd: typeof raw.cmd === 'string' ? raw.cmd : '',
      timeoutSec: typeof raw.timeoutSec === 'number' ? raw.timeoutSec : 0,
      files,
      limit: typeof limit === 'number' && Number.isFinite(limit) ? limit : null,
      worse: limit !== null && ['above', 'below'].includes(raw.worse) ? raw.worse : null,
      unit: typeof raw.unit === 'string' ? raw.unit.slice(0, 20) : '',
    }
  }
  if (raw.kind === 'reading') {
    if (check.string(raw.path, `${where}.path`, { nonEmpty: true })) {
      const why = agentPathProblem(raw.path, { checkout: null })
      if (why !== null) check.fail(`${where}.path`, why)
    }
    const line = (value, name) => (Number.isInteger(value) && value >= 1) || check.fail(`${where}.${name}`, 'must be a line number (an integer, 1 or greater)')
    if (line(raw.from, 'from') && line(raw.to, 'to')) {
      if (raw.to < raw.from) check.fail(`${where}.to`, 'must not be before "from"')
      else if (raw.to - raw.from + 1 > MAX_READING_LINES) check.fail(where, `a reading spans at most ${MAX_READING_LINES} lines`)
    }
    return { kind: 'reading', path: typeof raw.path === 'string' ? raw.path : '', from: raw.from, to: raw.to }
  }
  if (check.string(raw.image, `${where}.image`, { nonEmpty: true }) && /[/\\\0]/.test(raw.image)) check.fail(`${where}.image`, 'must be the name of an image of the look')
  if (given(raw.region)) check.string(raw.region, `${where}.region`)
  return { kind: 'look', image: typeof raw.image === 'string' ? raw.image : '', region: typeof raw.region === 'string' ? raw.region.slice(0, 500) : '' }
}

/**
 * FLOW.md F6.3, the second reviewer: `{ agrees: true | false, reason? }`.
 */
function validateConfirm(raw, check) {
  if (typeof raw.agrees !== 'boolean') check.fail('agrees', 'must be true or false')
  if (given(raw.reason)) check.string(raw.reason, 'reason')
  return { agrees: raw.agrees === true, reason: typeof raw.reason === 'string' ? raw.reason : '' }
}

/**
 * Section 7.7:
 * `{ tasks: [{ title, goal, acceptance, check: { cmd, timeoutSec }, look: { cmd, timeoutSec }, contractFiles, protected, scope, deps, priority }] }`.
 * Required: `tasks`; in a task `title`, `goal`, `acceptance` and `check.cmd`. The list fields default to
 * empty; `check.timeoutSec`, `look` and `priority` stay absent when not given (the ledger has the defaults).
 */
function validatePlan(raw, check, { checkout }) {
  if (!Array.isArray(raw.tasks)) {
    check.fail('tasks', 'must be an array')
    return { tasks: [] }
  }
  const tasks = []
  for (const [index, item] of raw.tasks.entries()) {
    const where = `tasks[${index}]`
    if (!isObject(item)) {
      check.fail(where, 'must be an object')
      continue
    }
    check.string(item.title, `${where}.title`, { nonEmpty: true })
    check.string(item.goal, `${where}.goal`, { nonEmpty: true })
    check.strings(item.acceptance, `${where}.acceptance`, { nonEmpty: true })
    const taskCheck = {}
    if (!isObject(item.check)) {
      check.fail(`${where}.check`, 'must be an object with cmd')
    } else {
      if (check.string(item.check.cmd, `${where}.check.cmd`, { nonEmpty: true })) taskCheck.cmd = item.check.cmd
      if (given(item.check.timeoutSec) && check.positive(item.check.timeoutSec, `${where}.check.timeoutSec`)) taskCheck.timeoutSec = item.check.timeoutSec
    }
    const lists = {}
    // FLOW.md F6.4: the probe the plan offers for a task whose acceptance is a property of what the game does.
    const look = {}
    if (given(item.look)) {
      if (!isObject(item.look)) check.fail(`${where}.look`, 'must be an object with cmd')
      else {
        if (check.string(item.look.cmd, `${where}.look.cmd`, { nonEmpty: true })) look.cmd = item.look.cmd
        if (given(item.look.timeoutSec) && check.positive(item.look.timeoutSec, `${where}.look.timeoutSec`)) look.timeoutSec = item.look.timeoutSec
      }
    }
    for (const key of ['contractFiles', 'protected', 'scope', 'deps']) {
      lists[key] = given(item[key]) && check.strings(item[key], `${where}.${key}`, { nonEmpty: true }) ? [...item[key]] : []
    }
    const task = { index, title: item.title, goal: item.goal, ...(typeof item.element === 'string' ? { element: item.element } : {}), ...(typeof item.area === 'string' ? { area: item.area } : {}), acceptance: Array.isArray(item.acceptance) ? [...item.acceptance] : [], ...(given(item.requirements) ? { requirements: check.strings(item.requirements, `${where}.requirements`, { nonEmpty: true }) ? [...item.requirements] : [] } : {}), check: taskCheck, ...lists, ...(Object.keys(look).length > 0 ? { look } : {}) }
    if (given(item.priority)) {
      if (typeof item.priority === 'number' && Number.isFinite(item.priority)) task.priority = item.priority
      else check.fail(`${where}.priority`, 'must be a number')
    }
    // FLOW.md F14.2: why a task serves no requirement, when it says so (kept in the plan's record only).
    if (typeof item.noRequirement === 'string' && item.noRequirement.trim() !== '') task.noRequirement = item.noRequirement.trim().slice(0, 500)
    const problems = []
    for (const path of lists.contractFiles) {
      const why = agentPathProblem(path, { checkout })
      if (why !== null) problems.push(`contractFiles ${JSON.stringify(path)}: ${why}`)
    }
    for (const dep of lists.deps) {
      if (!dep.startsWith('#')) continue
      const target = /^#(0|[1-9]\d*)$/.test(dep) ? Number(dep.slice(1)) : -1
      if (target < 0 || target >= raw.tasks.length) problems.push(`deps ${JSON.stringify(dep)}: does not name a task of this plan`)
      else if (target === index) problems.push(`deps ${JSON.stringify(dep)}: a task cannot depend on itself`)
    }
    tasks.push({ ...task, valid: problems.length === 0, problems })
  }
  // FLOW.md F3.5: a proposal of areas, validated and written by the supervisor (`areas.setAreas`).
  // FLOW.md F14.3: links, each validated by the supervisor when it is recorded (`links.addLinks`); a bad
  // link is refused on its own and does not spoil the plan.
  return {
    tasks,
    ...(Array.isArray(raw.areas) ? { areas: { areas: raw.areas, shared: Array.isArray(raw.shared) ? raw.shared : [] } } : {}),
    ...(Array.isArray(raw.links) ? { links: raw.links } : {}),
  }
}

/**
 * Section 7.6:
 * `{ verdict: "continue" | "replan" | "escalate", findings: [{ severity, claim, evidence: [...] }], questions: [] }`.
 * Required: `verdict`; in a finding `severity` and `claim`; in an evidence item `type`, plus `cmd` and
 * `expect` for a command and `path` for a file. `findings`, `evidence` and `questions` default to empty.
 */
function validateAudit(raw, check, { checkout }) {
  check.oneOf(raw.verdict, 'verdict', ['continue', 'replan', 'escalate'])
  const findings = []
  if (given(raw.findings) && !Array.isArray(raw.findings)) check.fail('findings', 'must be an array')
  for (const [index, item] of (Array.isArray(raw.findings) ? raw.findings : []).entries()) {
    const where = `findings[${index}]`
    if (!isObject(item)) {
      check.fail(where, 'must be an object')
      continue
    }
    check.oneOf(item.severity, `${where}.severity`, ['critical', 'major', 'minor'])
    check.string(item.claim, `${where}.claim`, { nonEmpty: true })
    const evidence = []
    if (given(item.evidence) && !Array.isArray(item.evidence)) check.fail(`${where}.evidence`, 'must be an array')
    for (const [at, entry] of (Array.isArray(item.evidence) ? item.evidence : []).entries()) {
      const spot = `${where}.evidence[${at}]`
      if (!isObject(entry)) {
        check.fail(spot, 'must be an object')
      } else if (entry.type === 'cmd') {
        check.string(entry.cmd, `${spot}.cmd`, { nonEmpty: true })
        check.oneOf(entry.expect, `${spot}.expect`, ['pass', 'fail'])
        evidence.push({ type: 'cmd', cmd: entry.cmd, expect: entry.expect, valid: true, problems: [] })
      } else if (entry.type === 'file') {
        if (!check.string(entry.path, `${spot}.path`, { nonEmpty: true })) continue
        const why = agentPathProblem(entry.path, { checkout })
        evidence.push({ type: 'file', path: entry.path, valid: why === null, problems: why === null ? [] : [`path ${JSON.stringify(entry.path)}: ${why}`] })
      } else {
        check.oneOf(entry.type, `${spot}.type`, ['cmd', 'file'])
      }
    }
    // Section 7.6: the existing tasks the finding is about. Read leniently: anything but a string is left out.
    const tasks = Array.isArray(item.tasks) ? [...new Set(item.tasks.filter((id) => typeof id === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(id)))].slice(0, 50) : []
    findings.push({ index, severity: item.severity, claim: item.claim, evidence, tasks })
  }
  if (given(raw.questions)) check.strings(raw.questions, 'questions')
  return { verdict: raw.verdict, findings, questions: Array.isArray(raw.questions) ? [...raw.questions] : [] }
}

/**
 * Section 6.5: `{ diagnosis, approach, files?: [paths], startFrom?: "previous" | "fresh" }`.
 */
function validateCoach(raw, check, { checkout }) {
  check.string(raw.diagnosis, 'diagnosis', { nonEmpty: true })
  check.string(raw.approach, 'approach', { nonEmpty: true })
  const files = []
  if (given(raw.files)) {
    if (!Array.isArray(raw.files)) check.fail('files', 'must be an array')
    else {
      for (const [at, path] of raw.files.entries()) {
        if (!check.string(path, `files[${at}]`, { nonEmpty: true })) continue
        // An agent-supplied path that breaks the rule of section 3 is left out, not an error: it is advice.
        if (agentPathProblem(path, { checkout }) === null) files.push(path)
      }
    }
  }
  if (given(raw.startFrom)) check.oneOf(raw.startFrom, 'startFrom', ['previous', 'fresh'])
  return {
    diagnosis: typeof raw.diagnosis === 'string' ? raw.diagnosis.slice(0, 4000) : '',
    approach: typeof raw.approach === 'string' ? raw.approach.slice(0, 4000) : '',
    files: files.slice(0, 20),
    startFrom: raw.startFrom === 'previous' ? 'previous' : 'fresh',
  }
}

/**
 * Section 7.9: `checkProblems: [{ claim, files?, evidence: [{ type: "cmd", cmd, expect }] }]`. Only command
 * evidence with `expect: "fail"` can confirm a problem; other evidence items are left out. A path in
 * `files` that breaks the rule for agent-supplied paths is left out and named in the problem's `problems`.
 * At most `MAX_CHECK_PROBLEMS` problems are read.
 * @returns {{ index: number, severity: 'major', claim: string, files: string[], evidence: object[], tasks: [], problems: string[] }[]}
 */
function readCheckProblems(value, check, { checkout }) {
  if (!given(value)) return []
  if (!Array.isArray(value)) {
    check.fail('checkProblems', 'must be an array')
    return []
  }
  const problems = []
  for (const [index, item] of value.slice(0, MAX_CHECK_PROBLEMS).entries()) {
    const where = `checkProblems[${index}]`
    if (!isObject(item)) {
      check.fail(where, 'must be an object')
      continue
    }
    check.string(item.claim, `${where}.claim`, { nonEmpty: true })
    const files = []
    const pathProblems = []
    if (given(item.files) && check.strings(item.files, `${where}.files`, { nonEmpty: true })) {
      for (const path of new Set(item.files.slice(0, MAX_TEST_FIX_FILES))) {
        const why = agentPathProblem(path, { checkout })
        if (why === null) files.push(path)
        else pathProblems.push(`files ${JSON.stringify(path)}: ${why}`)
      }
    }
    const evidence = []
    if (given(item.evidence) && !Array.isArray(item.evidence)) check.fail(`${where}.evidence`, 'must be an array')
    for (const [at, entry] of (Array.isArray(item.evidence) ? item.evidence : []).entries()) {
      const spot = `${where}.evidence[${at}]`
      if (!isObject(entry)) {
        check.fail(spot, 'must be an object')
        continue
      }
      if (entry.type !== 'cmd') continue
      if (!check.string(entry.cmd, `${spot}.cmd`, { nonEmpty: true }) || !check.oneOf(entry.expect, `${spot}.expect`, ['pass', 'fail'])) continue
      if (entry.expect === 'fail') evidence.push({ type: 'cmd', cmd: entry.cmd, expect: 'fail', valid: true, problems: [] })
    }
    problems.push({ index, severity: 'major', claim: item.claim, files, evidence, tasks: [], problems: pathProblems })
  }
  return problems
}

/**
 * Section 7.8: `{ verdict: "fits" | "too-large" | "missing-prerequisites" | "broken-check", estimate?: { toolCalls }, reason?,
 * prerequisites?: [{ claim, evidence: [{ type: "cmd", cmd, expect }] }], checkProblems?: [...] }`. Prerequisites
 * are read like audit findings (their evidence is reproduced by the supervisor); only command evidence is
 * accepted. `checkProblems` are section 7.9's.
 */
function validateSizing(raw, check, { checkout }) {
  check.oneOf(raw.verdict, 'verdict', ['fits', 'too-large', 'missing-prerequisites', 'broken-check'])
  let toolCalls = null
  if (given(raw.estimate)) {
    if (!isObject(raw.estimate)) check.fail('estimate', 'must be an object')
    else if (given(raw.estimate.toolCalls) && check.positive(raw.estimate.toolCalls, 'estimate.toolCalls')) toolCalls = raw.estimate.toolCalls
  }
  if (given(raw.reason)) check.string(raw.reason, 'reason')
  const audit = validateAudit({
    verdict: 'continue',
    findings: Array.isArray(raw.prerequisites) ? raw.prerequisites.map((item) => (isObject(item) ? { severity: 'major', ...item } : item)) : [],
  }, check, { checkout })
  if (given(raw.prerequisites) && !Array.isArray(raw.prerequisites)) check.fail('prerequisites', 'must be an array')
  const prerequisites = audit.findings.map((finding) => ({ ...finding, evidence: finding.evidence.filter((item) => item.type === 'cmd') }))
  const checkProblems = readCheckProblems(raw.checkProblems, check, { checkout })
  return { verdict: raw.verdict, estimate: { toolCalls }, reason: typeof raw.reason === 'string' ? raw.reason : '', prerequisites, checkProblems }
}

/**
 * Section 7.9, the check review: `{ verdict: "broken-check" | "check-ok", reason?, checkProblems?: [...] }`.
 */
function validateCheckReview(raw, check, { checkout }) {
  check.oneOf(raw.verdict, 'verdict', ['broken-check', 'check-ok'])
  if (given(raw.reason)) check.string(raw.reason, 'reason')
  const checkProblems = readCheckProblems(raw.checkProblems, check, { checkout })
  return { verdict: raw.verdict, reason: typeof raw.reason === 'string' ? raw.reason : '', checkProblems }
}

/**
 * Section 7.9, the test fix: `{ summary, files: ["path", ...] }`. Required: a non-empty `summary` and a
 * non-empty `files`. A path that breaks the rule for agent-supplied paths is left out and named in
 * `skipped`; at most `MAX_TEST_FIX_FILES` paths are read.
 */
function validateTestFix(raw, check, { checkout }) {
  check.string(raw.summary, 'summary', { nonEmpty: true })
  const files = []
  const skipped = []
  if (!Array.isArray(raw.files) || raw.files.length === 0) {
    check.fail('files', 'must be a non-empty array of paths')
  } else if (check.strings(raw.files, 'files', { nonEmpty: true })) {
    for (const path of new Set(raw.files.slice(0, MAX_TEST_FIX_FILES))) {
      const why = agentPathProblem(path, { checkout })
      if (why === null) files.push(path)
      else skipped.push({ path, reason: why })
    }
  }
  return { summary: typeof raw.summary === 'string' ? raw.summary : '', files, skipped }
}

/**
 * Section 7.9, the review of a test fix: `{ verdict: "pass" | "weakened", findings?: ["..."] }`.
 */
function validateTestFixReview(raw, check) {
  check.oneOf(raw.verdict, 'verdict', ['pass', 'weakened'])
  if (given(raw.findings)) check.strings(raw.findings, 'findings')
  return { verdict: raw.verdict, findings: Array.isArray(raw.findings) ? raw.findings.filter((item) => typeof item === 'string') : [] }
}

function validateManager(raw, check) {
  check.string(raw.summary, 'summary', { nonEmpty: true })
  if (!Array.isArray(raw.actions) || raw.actions.length > 20) check.fail('actions', 'must be an array of at most 20 actions')
  const actions = []
  for (const [i, action] of (Array.isArray(raw.actions) ? raw.actions : []).entries()) {
    if (!isObject(action)) { check.fail(`actions[${i}]`, 'must be an object'); continue }
    check.oneOf(action.kind, `actions[${i}].kind`, ['note', 'replan', 'prioritize', 'coach', 'retry', 'park', 'review-check', 'capacity', 'present-element', 'dispose', 'answer'])
    // RR-7: an answer names the question and says what it changes.
    if (action.kind === 'answer') {
      check.string(action.escalation, `actions[${i}].escalation`, { nonEmpty: true })
      check.string(action.ruling, `actions[${i}].ruling`, { nonEmpty: true })
      if (given(action.effect)) check.oneOf(action.effect, `actions[${i}].effect`, ['retry', 'none'])
    }
    check.string(action.reason, `actions[${i}].reason`, { nonEmpty: true })
    check.string(action.observation, `actions[${i}].observation`, { nonEmpty: true })
    // A task action with no target receives an individual refusal from the executor.
    // Keep the other actions and the manager's summary, with the original action budget and order.
    if (given(action.taskId)) check.string(action.taskId, `actions[${i}].taskId`, { nonEmpty: true })
    if (action.kind === 'prioritize' && (!Number.isInteger(action.priority) || action.priority < 0 || action.priority > 1000)) check.fail('priority', 'must be an integer from 0 to 1000')
    actions.push({ kind: action.kind, element: typeof action.element === 'string' ? action.element : null, runner: typeof action.runner === 'string' ? action.runner : null, capacity: Number.isInteger(action.capacity) ? action.capacity : null, taskId: action.taskId ?? null, reason: String(action.reason ?? '').slice(0, 3000), observation: String(action.observation ?? '').slice(0, 3000), approach: typeof action.approach === 'string' ? action.approach.slice(0, 4000) : '', probe: typeof action.probe === 'string' ? action.probe : null, expect: action.expect, priority: action.priority,
      // FLOW.md F9.3: what a disposition of an owner's remark names; only on a dispose action.
      ...(action.kind === 'dispose' ? { feedback: typeof action.feedback === 'string' ? action.feedback : null, as: action.as, ruling: typeof action.ruling === 'string' ? action.ruling.slice(0, 2000) : null, about: typeof action.about === 'string' ? action.about.slice(0, 120) : null } : {}),
      ...(action.kind === 'answer' ? { escalation: String(action.escalation ?? ''), ruling: String(action.ruling ?? '').slice(0, 2000), effect: action.effect === 'retry' ? 'retry' : 'none' } : {}) })
  }
  return { summary: String(raw.summary ?? '').slice(0, 4000), actions }
}

function validateDiscovery(raw, check) {
  if (!Array.isArray(raw.questions) || raw.questions.length > 12) check.fail('questions', 'must be an array of at most 12 questions')
  if (raw.draft !== null && !isObject(raw.draft)) check.fail('draft', 'must be an object or null')
  return { questions: Array.isArray(raw.questions) ? raw.questions : [], draft: raw.draft }
}

/**
 * FLOW.md F4.6, the auditor's part of the requirement audit:
 * `{ lines: [{ requirement, statements: [index], missing, task: <a task of a plan> | null }] }`.
 * Required: `lines`; in a line `requirement`, `statements` (indexes of the requirement's acceptance
 * statements, from 0) and `missing` (one sentence). A `task` is validated as a task of a plan is; its
 * problems stay on it (`valid`, `problems`) and the supervisor refuses it, not the whole answer.
 */
function validateRequirementLines(raw, check, { checkout }) {
  if (!Array.isArray(raw.lines)) {
    check.fail('lines', 'must be an array')
    return { lines: [] }
  }
  const lines = []
  for (const [index, item] of raw.lines.entries()) {
    const where = `lines[${index}]`
    if (!isObject(item)) {
      check.fail(where, 'must be an object')
      continue
    }
    check.string(item.requirement, `${where}.requirement`, { nonEmpty: true })
    check.string(item.missing, `${where}.missing`, { nonEmpty: true })
    const statements = Array.isArray(item.statements) && item.statements.every((at) => Number.isInteger(at) && at >= 0) ? [...item.statements] : null
    if (statements === null) check.fail(`${where}.statements`, 'must be an array of statement indexes (integers from 0)')
    let task = null
    if (given(item.task) && item.task !== null) {
      // Checked on its own: its problems stay on the task, which the supervisor refuses alone.
      const own = createChecker()
      const planned = validatePlan({ tasks: [item.task] }, own, { checkout }).tasks[0] ?? null
      const problems = [...own.problems.map((problem) => problem.replace(/^tasks\[0\]/, `${where}.task`)), ...(planned?.problems ?? [])]
      task = planned === null ? { valid: false, problems } : { ...planned, valid: problems.length === 0, problems }
    }
    lines.push({ requirement: item.requirement, statements: statements ?? [], missing: typeof item.missing === 'string' ? item.missing.trim() : '', task })
  }
  return { lines }
}

const VALIDATORS = {
  requirements: validateRequirementLines,
  discovery: validateDiscovery,
  manager: validateManager,
  plan: validatePlan,
  verdict: validateVerdict,
  audit: validateAudit,
  sizing: validateSizing,
  checkreview: validateCheckReview,
  testfix: validateTestFix,
  'testfix-review': validateTestFixReview,
  coach: validateCoach,
  confirm: validateConfirm,
}

/**
 * Validate a parsed plan, verdict or audit object and return it in normalized form: unknown fields
 * dropped, optional lists filled in, and every item that carries agent-supplied paths marked.
 *
 * - `verdict`: `{ verdict, counterexamples: [{ index, title, acceptance, cmd, timeoutSec, files, valid, problems }], ambiguities,
 *   observations: [{ index, title, statement, severity, evidence, valid, problems }] }` (FLOW.md F6.2)
 * - `confirm`: `{ agrees, reason }` (FLOW.md F6.3)
 * - `plan`: `{ tasks: [{ index, title, goal, acceptance, check: { cmd, timeoutSec? }, contractFiles, protected, scope, deps, priority?, valid, problems }] }`
 * - `audit`: `{ verdict, findings: [{ index, severity, claim, evidence: [{ type: "cmd", cmd, expect, valid, problems } | { type: "file", path, valid, problems }] }], questions }`
 * - `sizing`: `{ verdict, estimate: { toolCalls }, reason, prerequisites: [finding], checkProblems: [checkProblem] }`
 * - `checkreview`: `{ verdict, reason, checkProblems: [checkProblem] }`, a check problem being
 *   `{ index, severity, claim, files, evidence: [{ type: "cmd", cmd, expect: "fail", valid, problems }], tasks, problems }`
 * - `testfix`: `{ summary, files, skipped: [{ path, reason }] }`
 * - `testfix-review`: `{ verdict, findings }`
 *
 * An item with `valid: false` failed validation on its own (a path that breaks the section 3 rule, or,
 * in a plan, a `#n` dependency that names no other task of the plan); `problems` says why. It must not
 * be acted on: no task is created from it, its command is not run, its file supports nothing.
 *
 * @param {string} name one of `STRUCTURED_NAMES`
 * @param {unknown} raw the parsed JSON value
 * @param {{ checkout?: string | null, acceptanceCount?: number | null }} [options] `checkout`: the
 *   directory agent-supplied paths are resolved in (for the symbolic-link part of the path rule);
 *   `acceptanceCount`: for a verdict, the number of acceptance statements of the task, so an
 *   `acceptance` index beyond them is a shape problem
 * @returns {{ ok: boolean, value: object | null, problems: string[] }} `ok: false` means the object does
 *   not have the documented shape (the result is `undetermined`); `problems` then lists every reason
 */
export function validateStructured(name, raw, { checkout = null, acceptanceCount = null } = {}) {
  if (!STRUCTURED_NAMES.includes(name) && !FLOW_STRUCTURED_NAMES.includes(name)) throw new TypeError(`validateStructured: unknown output name ${JSON.stringify(name)}`)
  if (!isObject(raw)) return { ok: false, value: null, problems: ['the output must be a JSON object'] }
  const check = createChecker()
  const value = VALIDATORS[name](raw, check, { checkout, acceptanceCount })
  if (check.problems.length > 0) return { ok: false, value: null, problems: check.problems }
  return { ok: true, value, problems: [] }
}

/**
 * Read and validate the structured output of one planner, verifier or auditor run (section 8.3).
 *
 * 1. `<outDir>/<name>.json`, if anything exists at that path. It must be a regular file (not a symbolic
 *    link, FIFO or directory) of at most `maxBytes`.
 * 2. Otherwise the last fenced ```json block of `finalText`. Earlier blocks are never used, even when the
 *    last one does not parse.
 *
 * The file wins over the text and there is no falling back from a file that is present but unusable.
 *
 * @param {object} options
 * @param {string} options.name one of `STRUCTURED_NAMES`
 * @param {string} options.outDir the invocation's `RATCHET_OUT_DIR`
 * @param {string} [options.finalText] the runner result's `finalText`
 * @param {string | null} [options.checkout] see `validateStructured`
 * @param {number | null} [options.acceptanceCount] see `validateStructured`
 * @param {number} [options.maxBytes] default 4 MiB
 * @returns {{ state: 'ok' | 'undetermined', source: 'file' | 'text' | null, value: object | null,
 *   text: string | null, reason: string | null, detail: string | null, problems: string[] }}
 *   `state: "ok"`: `value` is the normalized object. `state: "undetermined"`: `reason` is `missing`
 *   (no file and no fenced block), `unreadable` (not a regular file, or it cannot be read), `too-large`,
 *   `unparseable` (not JSON) or `invalid` (wrong shape; `problems` lists why). `text` is what was read
 *   (for evidence), `source` where it came from.
 */
export function readStructured({ name, outDir, finalText = '', checkout = null, acceptanceCount = null, maxBytes = MAX_STRUCTURED_BYTES }) {
  if (!STRUCTURED_NAMES.includes(name) && !FLOW_STRUCTURED_NAMES.includes(name)) throw new TypeError(`readStructured: unknown output name ${JSON.stringify(name)}`)
  if (typeof outDir !== 'string' || outDir === '') throw new TypeError('readStructured: outDir is required')
  const undetermined = (source, reason, detail, extra = {}) => ({ state: 'undetermined', source, value: null, text: null, reason, detail, problems: [], ...extra })

  const file = join(outDir, `${name}.json`)
  // The role could change its output directory (its permissions, for one): a lookup that fails is an
  // unreadable output, never a supervisor error.
  let dirType
  let fileThere
  try {
    dirType = fileType(outDir)
    fileThere = dirType === 'dir' && fileType(file) !== null
  } catch (error) {
    return undetermined('file', 'unreadable', `the output directory cannot be read (${error?.code ?? error?.message ?? String(error)})`)
  }
  if (dirType !== null && dirType !== 'dir') return undetermined('file', 'unreadable', 'the output directory is not a directory')
  let text
  let source
  if (fileThere) {
    source = 'file'
    let read
    try {
      read = readFileLimited(file, maxBytes)
    } catch (error) {
      const why = isRatchetError(error, 'E_FILE_NOT_REGULAR') ? `${name}.json is not a regular file` : `${name}.json cannot be read: ${error?.message ?? error}`
      return undetermined(source, 'unreadable', why)
    }
    if (read === null) return undetermined(source, 'unreadable', `${name}.json disappeared while it was read`)
    if (read.truncated) return undetermined(source, 'too-large', `${name}.json is ${read.size} bytes; at most ${maxBytes} are read`)
    text = read.data.toString('utf8')
  } else {
    source = 'text'
    text = lastJsonBlock(finalText)
    if (text === null) return undetermined(null, 'missing', `no ${name}.json was written and the final text has no fenced json block`)
  }

  let raw
  try {
    raw = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text)
  } catch (error) {
    return undetermined(source, 'unparseable', `not valid JSON: ${error.message}`, { text })
  }
  const checked = validateStructured(name, raw, { checkout, acceptanceCount })
  if (!checked.ok) return undetermined(source, 'invalid', checked.problems.join('; '), { text, problems: checked.problems })
  return { state: 'ok', source, value: checked.value, text, reason: null, detail: null, problems: [] }
}
