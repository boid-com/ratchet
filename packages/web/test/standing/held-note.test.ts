/**
 * RS-4: what a held task says (S5, S6) and how a remedy is shown: in words, with its command as text to copy,
 * and nothing that acts on the run (RS brief, section 4: show, do not act).
 */
import type { RemedyStep, TaskHeld } from '@ratchet-ui/shared'
import { REMEDY_WORDS } from '@ratchet-ui/shared'
import { render, screen, within } from '@testing-library/svelte'
import { describe, expect, it } from 'vitest'
import { shellLine } from '../../src/lib/standing/command.ts'
import HeldNote from '../../src/lib/standing/HeldNote.svelte'
import { heldSentence } from '../../src/lib/standing/held.ts'
import RemedySteps from '../../src/lib/standing/RemedySteps.svelte'

const contract: RemedyStep = {
  action: 'task-contract',
  command: ['ratchet', 'task', 'contract', 'T3', '--contract-ref', 'REF'],
  targets: ['T3'],
}
const checkMissing: TaskHeld = {
  reason: 'check-missing',
  since: '2026-11-21T08:00:00.000Z',
  detail: 'test/mask.check.mjs is in no commit Ratchet can take it from',
  question: 'q-7',
  remedy: [contract],
}

describe('a remedy command is one line to copy into a shell', () => {
  it('leaves plain words as they are', () => {
    expect(shellLine(contract.command ?? [])).toBe('ratchet task contract T3 --contract-ref REF')
    expect(shellLine(['ratchet', 'integration', 'adopt', 'a1b2c3d4', '--repo', '/home/me/p'])).toBe(
      'ratchet integration adopt a1b2c3d4 --repo /home/me/p',
    )
  })

  it('quotes a word a shell would read differently, and an empty one', () => {
    expect(shellLine(['ratchet', 'task', 'retry', 'T 3'])).toBe("ratchet task retry 'T 3'")
    expect(shellLine(['echo', "it's", '$HOME', 'a;b', ''])).toBe("echo 'it'\\''s' '$HOME' 'a;b' ''")
  })
})

describe('the remedy steps', () => {
  it('say each step in words, in order, with its command as copyable text and no button that acts', () => {
    render(RemedySteps, {
      props: {
        steps: [contract, { action: 'wait', command: null, targets: [] }],
      },
    })
    const steps = screen.getAllByTestId('remedy-step')
    expect(steps.map((s) => s.dataset.action)).toEqual(['task-contract', 'wait'])
    expect(steps[0]?.textContent).toContain(REMEDY_WORDS['task-contract'])
    expect(within(steps[0] as HTMLElement).getByTestId('remedy-command').textContent).toContain(
      'ratchet task contract T3 --contract-ref REF',
    )
    expect(steps[1]?.textContent).toContain('Nothing to do: it ends by itself')
    expect(within(steps[1] as HTMLElement).queryByTestId('remedy-command')).toBeNull()
    // The only button is the copy button of the command block.
    expect(screen.getAllByRole('button')).toEqual([screen.getByRole('button', { name: 'Copy the command' })])
  })

  it('links a step that asks for an answer, or to decline by answering, to where its question is answered', () => {
    render(RemedySteps, {
      props: {
        steps: [
          { action: 'answer', command: null, targets: ['q-7'] },
          { action: 'decline', command: ['ratchet', 'decide', 'q-8', '<answer>'], targets: ['q-8'] },
        ],
        questionHref: (q: string) => `/p/demo/now#question-${q}`,
      },
    })
    expect(screen.getByRole('link', { name: 'question q-7' }).getAttribute('href')).toBe('/p/demo/now#question-q-7')
    expect(screen.getByRole('link', { name: 'question q-8' }).getAttribute('href')).toBe('/p/demo/now#question-q-8')
  })

  it('draws nothing when nothing ends it', () => {
    render(RemedySteps, { props: { steps: [] } })
    expect(screen.queryByTestId('remedy')).toBeNull()
  })
})

describe('the held note', () => {
  it('says why the task is held, since when, who must act, Ratchet’s detail, its question and what ends it', () => {
    render(HeldNote, { props: { held: checkMissing, project: 'demo' } })
    const note = screen.getByTestId('task-held')
    expect(note.dataset.reason).toBe('check-missing')
    expect(note.textContent).toContain('Held: its test file exists nowhere Ratchet can take it from')
    expect(note.querySelector('.head')?.textContent).toMatch(
      /^Held: its test file exists nowhere Ratchet can take it from · since \S/,
    )
    expect(screen.getByTestId('task-held-who').textContent).toContain('Waits for a person')
    expect(screen.getByTestId('task-held-who').textContent).toContain('The rest of the run goes on.')
    expect(screen.getByTestId('task-held-detail').textContent).toBe(checkMissing.detail)
    // Its own card on Now, which the address opens even among the collapsed technical issues (RS40-L1).
    expect(screen.getByTestId('task-held-question').getAttribute('href')).toBe('/p/demo/now#question-q-7')
    expect(within(screen.getByTestId('task-held-remedy')).getByTestId('remedy-command').textContent).toContain(
      'ratchet task contract T3 --contract-ref REF',
    )
  })

  it('says Ratchet goes on by itself when every step is to wait, and leaves out what it does not know', () => {
    const held: TaskHeld = {
      reason: 'crash-loop',
      since: null,
      detail: null,
      question: null,
      remedy: [{ action: 'wait', command: null, targets: [] }],
    }
    render(HeldNote, { props: { held, project: 'demo' } })
    expect(screen.getByTestId('task-held').textContent).toContain(heldSentence('crash-loop'))
    expect(screen.getByTestId('task-held').textContent).not.toContain('since')
    expect(screen.getByTestId('task-held-who').textContent).toContain('Ratchet goes on by itself')
    expect(screen.queryByTestId('task-held-detail')).toBeNull()
    expect(screen.queryByTestId('task-held-question')).toBeNull()
  })

  it('is worded from the shared words', () => {
    expect(heldSentence('check-missing')).toBe('Held: its test file exists nowhere Ratchet can take it from')
    expect(heldSentence('crash-loop')).toBe('Held: the supervisor was killed each time it ran')
  })
})

describe('RS-CMD: a remedy is shown and copied whole, with the project’s own Ratchet line', () => {
  it('a step that starts with the line keeps it: pasted anywhere, it runs the project’s own Ratchet on its own repo', () => {
    const line = ['node', '/opt/ratchet/bin/ratchet.mjs', '--repo', '/home/me/game']
    render(RemedySteps, {
      props: { steps: [{ action: 'task-retry', command: [...line, 'task', 'retry', 'add'], targets: [] }] },
    })
    expect(screen.getByTestId('remedy-command').textContent).toContain(
      'node /opt/ratchet/bin/ratchet.mjs --repo /home/me/game task retry add',
    )
  })
})
