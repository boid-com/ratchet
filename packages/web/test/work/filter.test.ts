import type { TaskSummary } from '@ratchet-ui/shared'
import { describe, expect, it } from 'vitest'
import { filterFromQuery, filterToQuery, isFiltering, matches, NOT_MAPPED } from '../../src/routes/work/filter.ts'

const task = (id: string, status: string, extra: Partial<TaskSummary> = {}): TaskSummary =>
  ({
    id,
    title: `Implement ${id}`,
    status,
    requirements: [],
    element: null,
    tries: 0,
    reviewerChecks: 0,
    ...extra,
  }) as TaskSummary

describe('the Work filter (WRK-3)', () => {
  const tasks = [
    task('T1', 'ready', { requirements: ['R1'], element: 'menu' }),
    task('T2', 'failed', { tries: 4, element: 'menu' }),
    task('T3', 'merged', { tries: 5, requirements: ['R2'] }),
    task('T4', 'running', { reviewerChecks: 3, requirements: ['R1'] }),
  ]
  const ids = (query: string, resolved?: ReadonlyMap<string, readonly string[]>) => {
    const f = filterFromQuery(new URLSearchParams(query))
    return tasks.filter((t) => matches(t, f, resolved)).map((t) => t.id)
  }

  it('filters by words, state, requirement, area and work not going well, all at once', () => {
    expect(ids('q=implement t1')).toEqual(['T1'])
    expect(ids('state=done')).toEqual(['T3'])
    expect(ids('req=R1')).toEqual(['T1', 'T4'])
    expect(ids(`req=${NOT_MAPPED}`)).toEqual(['T2'])
    expect(ids('area=menu')).toEqual(['T1', 'T2'])
    expect(ids('struggling=1')).toEqual(['T2', 'T4']) // T3 tried five times but is finished
    expect(ids('req=R1&struggling=1')).toEqual(['T4'])
    expect(ids('state=nonsense')).toEqual(['T1', 'T2', 'T3', 'T4']) // an unknown state is no filter
  })

  it('finds words in any field the list shows: state, last try, requirement, area, priority', () => {
    const more = [
      task('T7', 'ready', { priority: 40, requirements: ['R12'], element: 'pause-menu' }),
      task('T8', 'failed', { latestOutcome: 'verify-fail', tries: 2 }),
    ]
    const find = (q: string) =>
      more.filter((t) => matches(t, filterFromQuery(new URLSearchParams(`q=${q}`)))).map((t) => t.id)
    expect(find('ready')).toEqual(['T7'])
    expect(find('r12')).toEqual(['T7'])
    expect(find('pause')).toEqual(['T7'])
    expect(find('40')).toEqual(['T7'])
    expect(find('implement t8')).toEqual(['T8'])
    expect(find(encodeURIComponent('review'))).toEqual(['T8']) // its last try failed the review
  })

  it('uses the map’s resolution of requirement links when it has one', () => {
    const resolved = new Map([['T2', ['R1']]])
    expect(ids('req=R1', resolved)).toEqual(['T1', 'T2', 'T4'])
    expect(ids(`req=${NOT_MAPPED}`, resolved)).toEqual([])
  })

  it('lives in the address and keeps the other parameters', () => {
    const f = { text: ' jump ', column: 'ready' as const, requirement: 'R1', area: null, struggling: true }
    const query = filterToQuery(f, new URLSearchParams('view=board&area=old'))
    expect(query.toString()).toBe('view=board&q=jump&state=ready&req=R1&struggling=1')
    expect(filterFromQuery(query)).toEqual({ ...f, text: 'jump' })
    expect(isFiltering(filterFromQuery(new URLSearchParams('view=list')))).toBe(false)
  })
})
