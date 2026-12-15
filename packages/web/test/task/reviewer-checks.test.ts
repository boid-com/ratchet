import { TaskSchema, type TaskView } from '@ratchet-ui/shared'
import { render, screen } from '@testing-library/svelte'
import * as v from 'valibot'
import { afterEach, describe, expect, it, vi } from 'vitest'
import ReviewerChecks from '../../src/routes/task/ReviewerChecks.svelte'

/** TSK-6: checks reviews added, by the round that added them when a review is on file. */
describe('reviewer checks', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    document.body.innerHTML = ''
  })

  const task = v.parse(TaskSchema, {
    id: 'T1',
    title: 'Scarab',
    acceptance: ['It charges.', 'It stops.'],
    extraChecks: [
      { id: 'V1', acceptance: 1, cmd: 'python3 verify-wall.py', timeoutSec: 40, origin: 'verifier' },
      { id: 'V2', acceptance: 1, cmd: 'node verify-finite.mjs', timeoutSec: 30, origin: 'verifier' },
    ],
  })
  const attempts = [1, 2, 3].map((n) => ({ n, running: false, files: [] }))
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  const verdict = { decision: 'verify-fail', counterexamples: [], extraChecks: ['V1', 'V2'] }

  /**
   * The journal says tries 2 and 3 were reviewed; try 2's review is on file, try 3's records are gone. Every
   * request this serves succeeds; anything else is a failed request the page should not have made.
   */
  function serve(task = 'T1') {
    const failed: string[] = []
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/journal?') && url.includes('type=verify.result') && url.includes(`task=${task}`)) {
        const events = [2, 3].map((attempt) => ({
          seq: attempt,
          ts: '2026-11-19T00:00:00.000Z',
          type: 'verify.result',
          taskId: task,
          attempt,
        }))
        return json({ events, next: null, firstSeq: 1 })
      }
      if (url.endsWith(`/tasks/${task}/attempts/2/files`)) return json({ names: ['brief.md', 'verify.json'] })
      if (url.endsWith(`/tasks/${task}/attempts/3/files`)) return json({ names: null })
      if (url.endsWith(`/tasks/${task}/attempts/2/files/verify.json`)) {
        return json({
          name: 'verify.json',
          bytes: 1,
          from: 0,
          to: 1,
          text: JSON.stringify(verdict),
          modifiedAt: '2026-11-19T00:00:00.000Z',
        })
      }
      // The panel's action catalogue (lane D) is not this test's business; anything else would be a failure.
      if (!url.endsWith('/actions')) failed.push(url)
      return json({ error: { code: 'not_found', message: 'no' } }, 404)
    })
    vi.stubGlobal('fetch', fetch)
    return { fetch, failed }
  }

  it('asks only reviewed tries whose files hold a review, and heads each round (task-page-requests-missing-verify-json)', async () => {
    const { failed } = serve()
    render(ReviewerChecks, { props: { view: { task, attempts } as unknown as TaskView, projectId: 'p' } })
    await vi.waitFor(() => expect(document.body.textContent).toContain('Added after try 2'))
    expect(failed).toEqual([])
  })

  it('with no review on file, lists the checks with their commands and no "not known" heading', async () => {
    vi.stubGlobal('fetch', async () => json({ events: [], next: null, firstSeq: 1 }))
    render(ReviewerChecks, { props: { view: { task, attempts } as unknown as TaskView, projectId: 'p' } })
    expect(screen.getAllByTestId('reviewer-check')).toHaveLength(2)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(document.body.textContent).not.toMatch(/not known|not on file/)
    expect(document.body.textContent).toContain('python3 verify-wall.py')
    expect(document.body.textContent).toContain('node verify-finite.mjs')
  })

  it("drops the previous task's rounds when the page moves to another task", async () => {
    serve()
    const view = render(ReviewerChecks, { props: { view: { task, attempts } as unknown as TaskView, projectId: 'p' } })
    await vi.waitFor(() => expect(document.body.textContent).toContain('Added after try 2'))
    // Another task with checks of the same names and no finished try yet.
    const other = { ...task, id: 'T2' }
    await view.rerender({
      view: { task: other, attempts: [{ n: 1, running: true, files: [] }] } as unknown as TaskView,
      projectId: 'p',
    })
    await vi.waitFor(() => expect(document.body.textContent).not.toContain('Added after try'))
  })
})
