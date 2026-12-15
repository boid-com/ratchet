import { describe, expect, it } from 'vitest'
import { compileRoutes, pathOf, projectHref, projectOf, samePage } from '../src/router.ts'
import { routes } from '../src/routes.ts'

const match = compileRoutes(routes)

describe('the route table (RULINGS 13)', () => {
  it.each([
    ['/', 'Projects', undefined],
    ['/p/sample-workspace-a1b2c3d4/now', 'Now', 'now'],
    ['/p/x/work', 'Work', 'work'],
    ['/p/x/agents', 'Agents', 'agents'],
    ['/p/x/review', 'Review', 'review'],
    ['/p/x/review/8cc141889d02', 'Review', 'review'],
    ['/p/x/steer', 'Steer', 'steer'],
    ['/p/x/activity', 'Activity', 'activity'],
    ['/p/x/settings', 'Settings', 'settings'],
    ['/p/x/tasks/T0022', 'Task', 'work'],
    ['/p/x/runs/worker:T0022:3', 'Agent run', 'agents'],
    ['/__kit', 'Component kit', undefined],
  ])('%s opens %s', (path, title, section) => {
    const found = match(path)
    expect(found?.route.title).toBe(title)
    expect(found?.route.section).toBe(section)
  })

  it('extracts and decodes parameters', () => {
    expect(match('/p/my%20proj/tasks/T0001')?.params).toEqual({ project: 'my proj', task: 'T0001' })
    expect(match('/p/x/runs/worker%3AT0022%3A3')?.params.run).toBe('worker:T0022:3')
  })

  it('ignores a trailing slash and refuses unknown paths', () => {
    expect(match('/p/x/now/')?.route.title).toBe('Now')
    expect(match('/p/x/nowhere')).toBeNull()
    expect(match('/p/x/tasks')).toBeNull()
    expect(match('/p/%E0%A4%A/now')).toBeNull()
  })

  it('every screen but Projects and Now is a lazy chunk (ARCHITECTURE §12)', () => {
    for (const route of routes) {
      if (route.path === '/' || route.path === '/p/:project/now') expect(route.component).toBeDefined()
      else expect(route.load).toBeTypeOf('function')
    }
  })
})

describe('project paths', () => {
  it('finds the project of a path', () => {
    expect(projectOf('/p/abc/now')).toBe('abc')
    expect(projectOf('/p/a%2Fb/now')).toBe('a/b')
    expect(projectOf('/')).toBeNull()
    expect(projectOf('/projects/abc')).toBeNull()
  })
  it('builds project links and keeps the history moment', () => {
    expect(projectHref('abc', 'now')).toBe('/p/abc/now')
    expect(projectHref('a b', 'work', '2026-11-18T10:00:00Z')).toBe('/p/a%20b/work?at=2026-11-18T10%3A00%3A00Z')
    expect(pathOf('p', 'x', 'tasks', 'T 1')).toBe('/p/x/tasks/T%201')
  })
})

describe('the same page (ruling 33)', () => {
  const match = compileRoutes(routes)
  const same = (a: string, b: string) => samePage(match(a), match(b))
  it("treats Review's version as a choice inside the page", () => {
    expect(same('/p/x/review', '/p/x/review/abc')).toBe(true)
    expect(same('/p/x/review/abc', '/p/x/review/def')).toBe(true)
  })
  it('treats another task, another project or another section as another page', () => {
    expect(same('/p/x/tasks/T1', '/p/x/tasks/T2')).toBe(false)
    expect(same('/p/x/review', '/p/y/review')).toBe(false)
    expect(same('/p/x/now', '/p/x/work')).toBe(false)
    expect(same('/p/x/now', '/nowhere')).toBe(false)
  })
})
