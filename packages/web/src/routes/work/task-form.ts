/**
 * The task form (WRK-5 edit, WRK-8 add): validation that mirrors Ratchet's own rules (`ledger.mjs`,
 * `globs.mjs`, the trespass patterns of ARCHITECTURE §9.5), the parameters of exactly one command, and the
 * field a refusal from Ratchet belongs to.
 */

export interface TaskFields {
  title: string
  goal: string
  /** Only for a new task: the command that must fail today and pass when the task is done. */
  check: string
  accept: string[]
  scope: string[]
  deps: string[]
  requirements: string[]
  /** Only for a new task: the product element (area) it belongs to; Ratchet's edit cannot change it. */
  element: string
  priority: string
}

export type Field = keyof TaskFields

export interface FormContext {
  mode: 'add' | 'edit'
  /** For an edit: the task as it is, so a list Ratchet cannot empty is not emptied silently. */
  original?: TaskFields
  /** The task being edited (its own id is not a valid dependency). */
  self?: string
  /** Every task id and its dependencies, for existence and cycle checks. */
  deps: ReadonlyMap<string, readonly string[]>
  /** Requirement ids of the approved plan; a link outside it is a warning (the task is shown as Not mapped). */
  requirements?: ReadonlySet<string>
  /** Element ids of the approved plan; an element outside it is a warning. */
  elements?: ReadonlySet<string>
  /** Paths an agent must never see (repository, state directory): text naming them is refused. */
  forbidden?: readonly string[]
}

export interface FormProblems {
  errors: Partial<Record<Field, string>>
  warnings: Partial<Record<Field, string>>
}

const MAX = { title: 200, goal: 8000, check: 2000, accept: 2000 }

/** Ratchet's glob rule (`globs.mjs:validateGlob`). */
export function globProblem(glob: string): string | null {
  if (glob === '') return 'must not be empty'
  if (glob.includes('\0')) return 'must not contain a NUL character'
  if (glob.startsWith('/')) return 'must be relative to the repository root (no leading "/")'
  if (glob.endsWith('/')) return 'must not end with "/" (write "dir/**" for everything under dir)'
  for (const segment of glob.split('/')) {
    if (segment === '') return 'must not contain an empty path segment ("//")'
    if (segment === '.' || segment === '..') return `must not contain a "${segment}" path segment`
  }
  return null
}

/** Text an agent would be stopped for reading (Ratchet kills a worker that names these: F11). */
export function trespassIn(text: string, forbidden: readonly string[] = []): string | null {
  const lower = text.toLowerCase()
  if (lower.includes('/.ratchet') || lower.includes('.ratchet/')) return 'names Ratchet’s state directory'
  if (lower.includes('heldout')) return 'names the reviewer’s hidden checks'
  for (const path of forbidden) if (path && text.includes(path)) return `names ${path}`
  return null
}

function reachable(from: readonly string[], target: string, deps: ReadonlyMap<string, readonly string[]>): boolean {
  const seen = new Set<string>()
  const stack = [...from]
  while (stack.length > 0) {
    const id = stack.pop() as string
    if (id === target) return true
    if (seen.has(id)) continue
    seen.add(id)
    stack.push(...(deps.get(id) ?? []))
  }
  return false
}

export function validateTaskFields(fields: TaskFields, context: FormContext): FormProblems {
  const errors: FormProblems['errors'] = {}
  const warnings: FormProblems['warnings'] = {}
  const text = (field: 'title' | 'goal' | 'check', label: string) => {
    const value = fields[field].trim()
    if (value === '') errors[field] = `${label} is needed`
    else if (value.length > MAX[field]) errors[field] = `${label} is too long (at most ${MAX[field]} characters)`
    else {
      const trespass = trespassIn(value, context.forbidden)
      if (trespass) errors[field] = `${label} ${trespass}; an agent that reads it is stopped`
    }
  }
  text('title', 'A title')
  text('goal', 'A goal')
  if (context.mode === 'add') text('check', 'A check')

  for (const [i, statement] of fields.accept.entries()) {
    if (statement.trim() === '') errors.accept = `Statement ${i + 1} is empty`
    else if (statement.length > MAX.accept) errors.accept = `Statement ${i + 1} is too long`
    else if (trespassIn(statement, context.forbidden))
      errors.accept = `Statement ${i + 1} ${trespassIn(statement, context.forbidden)}`
    if (errors.accept) break
  }
  if (fields.accept.length > 50) errors.accept = 'At most 50 statements'

  for (const glob of fields.scope) {
    const problem = globProblem(glob.trim())
    if (problem) {
      errors.scope = `“${glob}” ${problem}`
      break
    }
  }

  const deps = fields.deps.map((d) => d.trim()).filter(Boolean)
  for (const dep of deps) {
    if (dep === context.self) errors.deps = 'A task cannot depend on itself'
    else if (!context.deps.has(dep)) errors.deps = `There is no task ${dep}`
    if (errors.deps) break
  }
  if (!errors.deps && context.self && reachable(deps, context.self, context.deps)) {
    errors.deps = `That would make a loop: ${context.self} would end up waiting for itself`
  }
  if (new Set(deps).size !== deps.length) errors.deps = 'A task is listed twice'

  for (const id of fields.requirements.map((r) => r.trim()).filter(Boolean)) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
      errors.requirements = `“${id}” is not a requirement id`
      break
    }
    if (context.requirements && context.requirements.size > 0 && !context.requirements.has(id) && !/-/.test(id)) {
      warnings.requirements = `${id} is not a requirement of the approved plan: the task will show under Not mapped`
    }
  }

  const element = fields.element.trim()
  if (context.mode === 'add' && element !== '') {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(element)) errors.element = `“${element}” is not an element id`
    else if (context.elements && context.elements.size > 0 && !context.elements.has(element))
      warnings.element = `${element} is not an element of the approved plan`
  }

  // `ratchet task edit` replaces a list with the values given and has no way to give none, except for
  // dependencies (`--no-deps`): emptying the others would be dropped without a word, so refuse it here.
  const original = context.mode === 'edit' ? context.original : undefined
  if (original) {
    const emptied = (key: 'accept' | 'scope' | 'requirements') =>
      original[key].some((x) => x.trim()) && !fields[key].some((x) => x.trim())
    if (emptied('accept')) errors.accept = 'Ratchet cannot remove every statement in an edit; keep at least one'
    if (emptied('scope')) errors.scope = 'Ratchet cannot remove every pattern in an edit; keep at least one'
    if (emptied('requirements')) errors.requirements = 'Ratchet cannot remove every link in an edit; keep at least one'
  }

  if (fields.priority.trim() !== '') {
    const value = Number(fields.priority)
    if (!Number.isInteger(value) || value < 0)
      errors.priority = 'Priority is a whole number, 0 or more (lower runs first)'
  }
  return { errors, warnings }
}

const clean = (items: readonly string[]) => items.map((s) => s.trim()).filter(Boolean)
const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === b[i])

/** The parameters of one `task.edit`: the task id and only the fields that changed. Null when nothing did. */
export function editParams(taskId: string, original: TaskFields, fields: TaskFields): Record<string, unknown> | null {
  const params: Record<string, unknown> = { taskId }
  if (fields.title.trim() !== original.title.trim()) params.title = fields.title.trim()
  if (fields.goal.trim() !== original.goal.trim()) params.goal = fields.goal.trim()
  for (const key of ['accept', 'scope', 'deps', 'requirements'] as const) {
    if (!same(clean(fields[key]), clean(original[key]))) params[key] = clean(fields[key])
  }
  if (fields.priority.trim() !== original.priority.trim() && fields.priority.trim() !== '')
    params.priority = Number(fields.priority)
  return Object.keys(params).length > 1 ? params : null
}

/** The parameters of one `task.add`. */
export function addParams(fields: TaskFields): Record<string, unknown> {
  return {
    title: fields.title.trim(),
    goal: fields.goal.trim(),
    check: fields.check.trim(),
    ...(clean(fields.accept).length ? { accept: clean(fields.accept) } : {}),
    ...(clean(fields.scope).length ? { scope: clean(fields.scope) } : {}),
    ...(clean(fields.deps).length ? { deps: clean(fields.deps) } : {}),
    ...(clean(fields.requirements).length ? { requirements: clean(fields.requirements) } : {}),
    ...(fields.element.trim() ? { element: fields.element.trim() } : {}),
    ...(fields.priority.trim() ? { priority: Number(fields.priority) } : {}),
  }
}

const FIELD_OF_PATH: Readonly<Record<string, Field>> = {
  title: 'title',
  goal: 'goal',
  check: 'check',
  acceptance: 'accept',
  accept: 'accept',
  scope: 'scope',
  protected: 'scope',
  deps: 'deps',
  dependencies: 'deps',
  requirements: 'requirements',
  requirement: 'requirements',
  element: 'element',
  priority: 'priority',
}

/**
 * The field a refusal belongs to: from a parameter path the server reported (`accept.2`), or from the start
 * of Ratchet's message (`acceptance[1]: must be …`, `deps: unknown task T9`). Null when it names none.
 */
export function fieldOfRefusal(message: string | null, paths: readonly string[] = []): Field | null {
  for (const path of paths) {
    const head = path.split(/[.[]/)[0] ?? ''
    if (FIELD_OF_PATH[head]) return FIELD_OF_PATH[head]
  }
  // Ratchet says `the change of task T0074 is refused: deps: task T9 does not exist; title: …`.
  const text = message ?? ''
  const body = text.includes('refused: ') ? text.slice(text.indexOf('refused: ') + 'refused: '.length) : text
  for (const part of body.split('; ')) {
    const head = /^\s*([a-z]+)(?:\[\d+\]|\.\w+)*\s*:/i.exec(part)?.[1]?.toLowerCase()
    if (head && FIELD_OF_PATH[head]) return FIELD_OF_PATH[head]
  }
  return null
}

/** Split a textarea into list items: one per line. */
export const lines = (value: string): string[] =>
  value
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)
