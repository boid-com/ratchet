/**
 * RS-4, S7: work no task made, set aside on its branch, shown beside the finished work as what it is, with the
 * command that brings it back through the same checks, as text to copy (RS brief: show, do not act).
 */
import type { ForeignWork } from '@ratchet-ui/shared'
import { render, screen, within } from '@testing-library/svelte'
import { describe, expect, it } from 'vitest'
import SetAsideWork from '../../src/routes/review/SetAsideWork.svelte'

const work = (n: number, over: Partial<ForeignWork> = {}): ForeignWork => {
  const commit = `${String(n).repeat(8)}aaaaaaaabbbbbbbbccccccccdddddddd`.slice(0, 40)
  return {
    ref: `refs/heads/ratchet/foreign/2026-11-21T08-00-0${n}-000Z`,
    commit,
    subject: `Hand fix ${n}`,
    author: 'Pat Doe',
    at: '2026-11-21T08:00:00.000Z',
    how: 'restored',
    adoptedAt: null,
    // The remedy as the server sends it (lane F, standing.ts).
    remedy: [{ action: 'integration-adopt', command: ['ratchet', 'integration', 'adopt', commit], targets: [commit] }],
    ...over,
  }
}

describe('work no task made', () => {
  it('says what it is, which commit, by whom, on which branch, and the command that brings it back', () => {
    const one = work(1)
    render(SetAsideWork, { props: { project: 'demo', foreign: [one] } })
    const section = screen.getByTestId('set-aside')
    expect(section.textContent).toContain('Work no task made was taken out of the finished work')
    expect(section.querySelector('.lead')?.textContent?.trim()).toBe(
      'Work no task made was taken out of the finished work. It is kept on its branch, apart from the finished work. Waits for a person.',
    )
    const item = screen.getByTestId('set-aside-item')
    expect(item.dataset.commit).toBe(one.commit)
    expect(item.textContent).toContain('Hand fix 1')
    expect(item.textContent).toContain(one.commit.slice(0, 8))
    expect(item.textContent).toContain('by Pat Doe')
    expect(within(item).getByTestId('set-aside-ref').textContent).toBe(one.ref)
    const remedy = within(item).getByTestId('set-aside-remedy')
    expect(remedy.textContent).toContain('Bring the commit back through the same checks')
    expect(within(remedy).getByTestId('remedy-command').textContent).toContain(
      `ratchet integration adopt ${one.commit}`,
    )
    // Nothing acts on the run: the only button copies the command.
    expect(screen.getAllByRole('button')).toEqual([screen.getByRole('button', { name: 'Copy the command' })])
  })

  it('says how it came to be set aside', () => {
    render(SetAsideWork, { props: { project: 'demo', foreign: [work(3, { how: 'suite' })] } })
    expect(screen.getByTestId('set-aside-item').dataset.how).toBe('suite')
    expect(screen.getByTestId('set-aside-item').textContent).toContain(
      'Taken out because the full test suite failed with it',
    )
  })

  it('work brought back says when, offers nothing to run, and the section no longer waits for a person', () => {
    render(SetAsideWork, { props: { project: 'demo', foreign: [work(4, { adoptedAt: '2026-11-21T09:00:00.000Z' })] } })
    const item = screen.getByTestId('set-aside-item')
    expect(item.textContent).toContain('Kept when Ratchet put its branch back')
    expect(within(item).getByTestId('set-aside-adopted').textContent).toContain('Brought back through the same checks')
    expect(within(item).queryByTestId('remedy-command')).toBeNull()
    expect(screen.getByTestId('set-aside').textContent).not.toContain('Waits for a person')
    expect(screen.queryAllByRole('button')).toEqual([])
  })

  it('lists what still waits before what was brought back', () => {
    render(SetAsideWork, {
      props: { project: 'demo', foreign: [work(5, { adoptedAt: '2026-11-21T09:00:00.000Z' }), work(6)] },
    })
    expect(screen.getAllByTestId('set-aside-item').map((li) => li.dataset.commit?.slice(0, 1))).toEqual(['6', '5'])
  })

  it('links the question Ratchet asked about it to its card on Now, which opens even among the technical issues', () => {
    render(SetAsideWork, { props: { project: 'demo', foreign: [work(7, { question: 'E0001', waits: true })] } })
    expect(screen.getByTestId('set-aside-question').getAttribute('href')).toBe('/p/demo/now#question-E0001')
    expect(screen.getByTestId('set-aside-question').textContent).toBe('E0001')
  })

  it('work that no longer waits by Ratchet’s records says why, offers nothing to run, and is listed after what waits', () => {
    render(SetAsideWork, {
      props: {
        project: 'demo',
        foreign: [
          work(8, { question: 'E0002', waits: false, state: 'dismissed' }),
          work(9, { question: 'E0003', waits: false, state: 'settled' }),
          work(1, { waits: true }),
        ],
      },
    })
    const items = screen.getAllByTestId('set-aside-item')
    expect(items.map((li) => li.dataset.commit?.slice(0, 1))).toEqual(['1', '8', '9'])
    expect(within(items[1] as HTMLElement).getByTestId('set-aside-settled').textContent).toContain(
      'Said not to be wanted',
    )
    expect(within(items[2] as HTMLElement).getByTestId('set-aside-settled').textContent).toContain(
      'Its question was answered',
    )
    expect(within(items[1] as HTMLElement).queryByTestId('remedy-command')).toBeNull()
  })

  it('says it waits for a person only while something does', () => {
    render(SetAsideWork, { props: { project: 'demo', foreign: [work(8, { waits: false, state: 'settled' })] } })
    expect(screen.getByTestId('set-aside').textContent).not.toContain('Waits for a person')
  })

  it('leaves out what is not known', () => {
    render(SetAsideWork, { props: { project: 'demo', foreign: [work(2, { subject: null, author: null, at: null })] } })
    const item = screen.getByTestId('set-aside-item')
    // Null is not known, not empty: the commit names it.
    expect(item.querySelector('.subject')?.textContent).toBe('Commit 22222222')
    expect(item.textContent).not.toContain('no message')
    expect(item.textContent).not.toContain('by ')
  })

  it('folds away all but the newest five', () => {
    render(SetAsideWork, { props: { project: 'demo', foreign: [1, 2, 3, 4, 5, 6, 7].map((n) => work(n)) } })
    expect(screen.getByTestId('set-aside-more').textContent).toBe('2 more')
    expect(screen.getAllByTestId('set-aside-item')).toHaveLength(7)
    expect(screen.getByTestId('set-aside-more').closest('details')?.open).toBe(false)
  })
})
