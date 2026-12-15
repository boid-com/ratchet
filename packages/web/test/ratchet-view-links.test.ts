/**
 * The links ratchet-view writes into the operator's conversation (`vendor/dsh-plugins/ratchet-view/links.js`) lead
 * to pages this website has: every entry of its `PAGES` table is matched against the route table here, and the
 * question's anchor against the id the question card carries. A route renamed here fails this test instead of
 * leaving a dead link in the conversation (the owner's decision of 21 November; lane D, VIEW1 1b).
 */
import { render } from '@testing-library/svelte'
import { describe, expect, it } from 'vitest'
import { PAGES } from '../../../vendor/dsh-plugins/ratchet-view/links.js'
import type { ActionsState } from '../src/lib/live/actions.svelte.ts'
import { compileRoutes } from '../src/router.ts'
import QuestionCard from '../src/routes/now/QuestionCard.svelte'
import { routes } from '../src/routes.ts'
import { question } from './fixtures/project-view.ts'

const match = compileRoutes(routes)

/** The route each page of the plugin's table must land on here, by its title. */
const EXPECTED: Record<keyof typeof PAGES, string> = {
  projects: 'Projects',
  now: 'Now',
  work: 'Work',
  task: 'Task',
  question: 'Now',
  review: 'Review',
  steer: 'Steer',
  settings: 'Settings',
}

describe('ratchet-view’s links into this website', () => {
  it('every page in the plugin’s table is a route here, with its project and its task', () => {
    expect(Object.keys(PAGES).sort()).toEqual(Object.keys(EXPECTED).sort())
    for (const [page, title] of Object.entries(EXPECTED)) {
      const url = new URL(
        PAGES[page as keyof typeof PAGES]('sample-workspace-a1b2c3d4', 'T0137'),
        'https://site.example',
      )
      const found = match(url.pathname)
      expect(found?.route.title, page).toBe(title)
      if (page !== 'projects') expect(found?.params.project, page).toBe('sample-workspace-a1b2c3d4')
      if (page === 'task') expect(found?.params.task).toBe('T0137')
    }
  })

  it('a question’s link names the id its card carries on the Now page, which the router scrolls to', () => {
    const actions: ActionsState = { catalogue: {}, problem: null, available: () => null }
    render(QuestionCard, {
      props: { projectId: 'p', question: question({ id: 'E0077', lane: 'you' }), task: undefined, actions },
    })
    const anchor = new URL(PAGES.question('p', 'E0077'), 'https://site.example').hash.slice(1)
    expect(anchor).toBe('question-E0077')
    expect(document.getElementById(anchor)?.dataset.testid).toBe('question-E0077')
  })
})
