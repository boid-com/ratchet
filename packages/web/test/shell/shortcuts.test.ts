import type { AgentRun } from '@ratchet-ui/shared'
import { describe, expect, it, vi } from 'vitest'
import { paletteItems } from '../../src/shell/palette-items.ts'
import { SEQUENCE_MS, ShortcutReader } from '../../src/shell/shortcuts.ts'

const key = (k: string, extra: Partial<KeyboardEvent> & { target?: EventTarget | null } = {}) => ({
  key: k,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  defaultPrevented: false,
  target: document.body,
  ...extra,
})

describe('page-wide shortcuts (UX §8)', () => {
  it('Ctrl K and ⌘K open the palette, even from a field', () => {
    const reader = new ShortcutReader()
    const field = document.createElement('input')
    expect(reader.read(key('k', { ctrlKey: true, target: field }), 0)).toEqual({ kind: 'palette' })
    expect(reader.read(key('K', { metaKey: true }), 0)).toEqual({ kind: 'palette' })
  })

  it('g then a letter jumps to a screen within the time allowed', () => {
    const reader = new ShortcutReader()
    expect(reader.read(key('g'), 1000)).toBeNull()
    expect(reader.read(key('n'), 1500)).toEqual({ kind: 'go', to: 'now' })
    for (const [letter, to] of [
      ['w', 'work'],
      ['a', 'agents'],
      ['r', 'review'],
      ['s', 'steer'],
      ['p', 'projects'],
    ]) {
      reader.read(key('g'), 0)
      expect(reader.read(key(letter as string), 10)).toEqual({ kind: 'go', to })
    }
    reader.read(key('g'), 0)
    expect(reader.read(key('n'), SEQUENCE_MS + 1)).toBeNull()
    reader.read(key('g'), 0)
    expect(reader.read(key('x'), 10)).toBeNull()
    expect(reader.read(key('n'), 20)).toBeNull()
  })

  it('/ focuses search; letters typed in a field or with a modifier are left alone', () => {
    const reader = new ShortcutReader()
    expect(reader.read(key('/'), 0)).toEqual({ kind: 'search' })
    const area = document.createElement('textarea')
    expect(reader.read(key('g', { target: area }), 0)).toBeNull()
    expect(reader.read(key('n', { target: area }), 10)).toBeNull()
    expect(reader.read(key('/', { target: area }), 20)).toBeNull()
    expect(reader.read(key('g', { altKey: true }), 30)).toBeNull()
    const radio = Object.assign(document.createElement('input'), { type: 'radio' })
    expect(reader.read(key('/', { target: radio }), 40)).toEqual({ kind: 'search' })
    expect(reader.read(key('/', { defaultPrevented: true }), 50)).toBeNull()
  })
})

describe('what the palette offers', () => {
  const run = {
    id: 'run-1',
    role: 'worker',
    taskId: 'T0022',
    attempt: 3,
    status: 'running',
    purpose: 'write the code',
    runner: 'local',
    model: null,
  } as unknown as AgentRun

  it('lists screens with their shortcuts, every project, the open project’s tasks and runs, and the theme', () => {
    const toggleTheme = vi.fn()
    const items = paletteItems({
      projects: [{ id: 'plat-1', name: 'platformer', repo: '/home/x/platformer' }],
      current: { id: 'plat-1', name: 'platformer' },
      tasks: [{ id: 'T0022', title: 'Jump physics', status: 'running' }],
      runs: [run],
      theme: 'dark',
      toggleTheme,
    })
    expect(items.find((i) => i.id === 'screen:now')).toMatchObject({ href: '/p/plat-1/now', keys: ['g', 'n'] })
    expect(items.find((i) => i.id === 'screen:activity')?.keys).toBeUndefined()
    expect(items.find((i) => i.id === 'project:plat-1')).toMatchObject({ label: 'platformer', href: '/p/plat-1/now' })
    expect(items.find((i) => i.id === 'task:T0022')).toMatchObject({
      label: 'Jump physics',
      href: '/p/plat-1/tasks/T0022',
      keywords: 'T0022',
    })
    expect(items.find((i) => i.id === 'run:run-1')).toMatchObject({ href: '/p/plat-1/runs/run-1' })
    expect(items.find((i) => i.id === 'run:run-1')?.label).toMatch(/T0022, try 3$/)
    const theme = items.find((i) => i.id === 'action:theme')
    expect(theme?.label).toBe('Switch to the light theme')
    theme?.run?.()
    expect(toggleTheme).toHaveBeenCalled()
  })

  it('says a run was guided by the operator, and finds it by that word (GDN-5)', () => {
    const items = paletteItems({
      projects: [],
      current: { id: 'plat-1', name: 'platformer' },
      tasks: [],
      runs: [{ ...run, steered: true } as AgentRun, { ...run, id: 'run-2', steered: false } as AgentRun],
      theme: 'dark',
      toggleTheme: () => {},
    })
    expect(items.find((i) => i.id === 'run:run-1')?.detail).toBe('running · guided · write the code')
    expect(items.find((i) => i.id === 'run:run-1')?.keywords).toContain('guided')
    expect(items.find((i) => i.id === 'run:run-2')?.detail).not.toContain('guided')
  })

  it('reaches every project’s tasks and runs, the open project’s first, the others named (UX-3)', () => {
    const items = paletteItems({
      projects: [],
      current: { id: 'plat-1', name: 'platformer' },
      tasks: [{ id: 'T0022', title: 'Jump physics', status: 'running' }],
      runs: [run],
      elsewhere: [
        {
          project: { id: 'mini-2', name: 'sample-project' },
          tasks: [{ id: 'T0022', title: 'Coyote time', status: 'ready' }],
          runs: [{ ...run, id: 'run-9' } as AgentRun],
        },
        // The open project never appears twice.
        { project: { id: 'plat-1', name: 'platformer' }, tasks: [{ id: 'T9', title: 'x', status: 'ready' }], runs: [] },
      ],
      theme: 'dark',
      toggleTheme: () => {},
    })
    const tasks = items.filter((i) => i.group === 'Tasks')
    expect(tasks.map((i) => i.id)).toEqual(['task:T0022', 'task:mini-2:T0022'])
    expect(tasks[1]).toMatchObject({
      label: 'Coyote time',
      detail: 'T0022 · waiting to start · sample-project',
      href: '/p/mini-2/tasks/T0022',
    })
    expect(tasks[1]?.keywords).toContain('sample-project')
    expect(items.find((i) => i.id === 'run:mini-2:run-9')).toMatchObject({ href: '/p/mini-2/runs/run-9' })
    expect(items.find((i) => i.id === 'run:mini-2:run-9')?.detail).toMatch(/· sample-project$/)
  })

  it('lists the tasks in work first, then waiting ones, then finished ones', () => {
    const items = paletteItems({
      projects: [],
      current: { id: 'p', name: 'p' },
      tasks: [
        { id: 'A', title: 'a', status: 'merged' },
        { id: 'B', title: 'b', status: 'ready' },
        { id: 'C', title: 'c', status: 'running' },
        { id: 'D', title: 'd', status: 'rejected' },
      ],
      runs: [],
      theme: 'light',
      toggleTheme: () => {},
    })
    expect(items.filter((i) => i.group === 'Tasks').map((i) => i.keywords)).toEqual(['C', 'B', 'A', 'D'])
  })

  it('without an open project, offers only the global screens and the projects', () => {
    const items = paletteItems({
      projects: [],
      current: null,
      tasks: [],
      runs: [],
      theme: 'light',
      toggleTheme: () => {},
    })
    expect(items.map((i) => i.id)).toEqual(['action:theme', 'screen:projects', 'screen:new'])
  })
})
