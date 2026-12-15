import { describe, expect, it } from 'vitest'
import {
  addParams,
  editParams,
  fieldOfRefusal,
  globProblem,
  type TaskFields,
  trespassIn,
  validateTaskFields,
} from '../../src/routes/work/task-form.ts'

const fields = (extra: Partial<TaskFields> = {}): TaskFields => ({
  title: 'Implement add',
  goal: 'add(a, b) returns the sum',
  check: 'node test/add.check.mjs',
  accept: ['add(1, 2) returns 3'],
  scope: ['src/**'],
  deps: [],
  requirements: [],
  element: '',
  priority: '100',
  ...extra,
})
const deps = new Map<string, string[]>([
  ['A', []],
  ['B', ['A']],
  ['C', ['B']],
])

describe('task form validation (WRK-5, WRK-8)', () => {
  it('accepts a complete task', () => {
    expect(validateTaskFields(fields(), { mode: 'add', deps }).errors).toEqual({})
  })

  it('needs a title, a goal and, for a new task, a check', () => {
    const { errors } = validateTaskFields(fields({ title: ' ', goal: '', check: '' }), { mode: 'add', deps })
    expect(Object.keys(errors).sort()).toEqual(['check', 'goal', 'title'])
    expect(validateTaskFields(fields({ check: '' }), { mode: 'edit', self: 'C', deps }).errors.check).toBeUndefined()
  })

  it('applies Ratchet’s glob rules to the scope', () => {
    expect(globProblem('src/**')).toBeNull()
    for (const bad of ['/etc/**', 'src/', 'a//b', '../x', 'a/./b']) expect(globProblem(bad), bad).not.toBeNull()
    expect(validateTaskFields(fields({ scope: ['src/', 'x'] }), { mode: 'add', deps }).errors.scope).toMatch(
      /“src\/” must not end/,
    )
  })

  it('refuses unknown, self and looping dependencies', () => {
    expect(validateTaskFields(fields({ deps: ['Z'] }), { mode: 'add', deps }).errors.deps).toBe('There is no task Z')
    expect(validateTaskFields(fields({ deps: ['A'] }), { mode: 'edit', self: 'A', deps }).errors.deps).toMatch(/itself/)
    // A depends on nothing; making A depend on C (which waits for B, which waits for A) loops.
    expect(validateTaskFields(fields({ deps: ['C'] }), { mode: 'edit', self: 'A', deps }).errors.deps).toMatch(/loop/)
    expect(validateTaskFields(fields({ deps: ['B'] }), { mode: 'edit', self: 'C', deps }).errors.deps).toBeUndefined()
  })

  it('refuses text that would get an agent stopped for trespassing', () => {
    expect(trespassIn('read /home/x/repo/.ratchet/state.json')).not.toBeNull()
    expect(trespassIn('look at the heldout files')).not.toBeNull()
    const { errors } = validateTaskFields(fields({ goal: 'Fix /home/operator/projects/game/src' }), {
      mode: 'add',
      deps,
      forbidden: ['/home/operator/projects/game'],
    })
    expect(errors.goal).toMatch(/names \/home\/operator\/projects\/game/)
  })

  it('warns, without refusing, when a requirement link is outside the approved plan', () => {
    const problems = validateTaskFields(fields({ requirements: ['R99'] }), {
      mode: 'edit',
      self: 'C',
      deps,
      requirements: new Set(['R01']),
    })
    expect(problems.errors).toEqual({})
    expect(problems.warnings.requirements).toMatch(/Not mapped/)
  })

  it('refuses to empty a list Ratchet cannot empty in an edit, but lets the dependencies go (WRK-5)', () => {
    const original = fields({ deps: ['A'], requirements: ['R01'] })
    const emptied = fields({ accept: [], scope: [''], deps: [], requirements: [] })
    const { errors } = validateTaskFields(emptied, { mode: 'edit', self: 'C', deps, original })
    expect(errors.accept).toMatch(/cannot remove every statement/)
    expect(errors.scope).toMatch(/cannot remove every pattern/)
    expect(errors.requirements).toMatch(/cannot remove every link/)
    expect(errors.deps).toBeUndefined()
    // A list that was empty may stay empty; a new task may have none.
    const bare = fields({ accept: [], requirements: [] })
    expect(validateTaskFields(bare, { mode: 'edit', self: 'C', deps, original: bare }).errors).toEqual({})
    expect(validateTaskFields(bare, { mode: 'add', deps }).errors).toEqual({})
  })

  it('edits only what changed, in one command', () => {
    const original = fields()
    expect(editParams('T1', original, fields())).toBeNull()
    expect(editParams('T1', original, fields({ title: 'Implement add well', scope: ['src/**', 'lib/**'] }))).toEqual({
      taskId: 'T1',
      title: 'Implement add well',
      scope: ['src/**', 'lib/**'],
    })
    expect(addParams(fields({ accept: [], deps: ['A'] }))).toEqual({
      title: 'Implement add',
      goal: 'add(a, b) returns the sum',
      check: 'node test/add.check.mjs',
      scope: ['src/**'],
      deps: ['A'],
      priority: 100,
    })
  })

  it('lets a new task name the requirements and the area it serves (lane R pass 2 item 12)', () => {
    const add = fields({ requirements: ['R01', ' '], element: 'E2' })
    expect(addParams(add)).toMatchObject({ requirements: ['R01'], element: 'E2' })
    const context = { mode: 'add' as const, deps, requirements: new Set(['R01']), elements: new Set(['E1']) }
    expect(validateTaskFields(add, context).warnings.element).toMatch(/not an element of the approved plan/)
    expect(validateTaskFields(fields({ element: 'bad id' }), context).errors.element).toMatch(/not an element id/)
    expect(validateTaskFields(fields({ element: 'bad id' }), { ...context, mode: 'edit', self: 'C' }).errors).toEqual(
      {},
    )
  })

  it('puts a refusal beside the field it names', () => {
    expect(fieldOfRefusal('acceptance[1]: must be a non-empty string')).toBe('accept')
    expect(fieldOfRefusal('deps: unknown task T9')).toBe('deps')
    expect(fieldOfRefusal(null, ['scope.0'])).toBe('scope')
    expect(fieldOfRefusal('the task is running')).toBeNull()
  })

  it('reads Ratchet’s own refusal of an edit, which names the task first and joins its problems with “; ”', () => {
    // The text `ledger.mjs` editTask throws (E_USAGE_TASK_EDIT).
    expect(fieldOfRefusal('the change of task T0074 is refused: deps: task T9 does not exist')).toBe('deps')
    expect(
      fieldOfRefusal(
        'the change of task T0074 is refused: nothing: odd; protected: nothing would protect the check any more',
      ),
    ).toBe('scope')
    expect(fieldOfRefusal('the change of task T0074 is refused: the task is running')).toBeNull()
  })
})
