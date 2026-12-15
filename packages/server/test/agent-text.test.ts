/**
 * PRODUCT §7.6, ARCHITECTURE §9.5: the interface never sends an agent text that names the repository, the
 * state directory, `/.ratchet` or `heldout`. Ratchet stores an answer (appended to DECISIONS.md, which every
 * brief includes), a task's text, the goal and a product answer or change request unchecked and puts them in
 * agents' prompts, where a worker that repeats them is stopped by the trespass monitor (research 04: six
 * trespass kills on the platformer, one from a path typed into a task's goal). So the queue refuses them
 * before anything runs (var/night/issues/r-agent-text-unchecked.md).
 */
import type { ActionName } from '@ratchet-ui/shared'
import { describe, expect, it } from 'vitest'
import { actionDef } from '../src/commands/catalogue.ts'

const project = { repo: '/home/u/game', stateDir: '/home/u/game/.ratchet' }
const SHA = 'e'.repeat(64)

/** An action, its parameters with `text` in one field, and that field's name in the refusal. */
const FIELDS: [ActionName, (text: string) => Record<string, unknown>, string][] = [
  ['question.answer', (text) => ({ questionId: 'E0001', answer: text, follow: 'retry' }), 'answer'],
  ['discovery.answer', (text) => ({ questionId: 'audience', answer: text }), 'answer'],
  ['discovery.accept', (text) => ({ elementId: 'menu', presentation: SHA, criteria: [1], feedback: text }), 'feedback'],
  ['discovery.feedback', (text) => ({ elementId: 'menu', presentation: SHA, feedback: text }), 'feedback'],
  ['task.add', (text) => ({ title: text, goal: 'g', check: 'npm test' }), 'title'],
  ['task.add', (text) => ({ title: 'Jump', goal: text, check: 'npm test' }), 'goal'],
  ['task.add', (text) => ({ title: 'Jump', goal: 'g', check: `npm test # ${text}` }), 'check'],
  [
    'task.add',
    (text) => ({ title: 'Jump', goal: 'g', check: 'npm test', accept: ['works', text] }),
    'acceptance criteria',
  ],
  ['task.add', (text) => ({ title: 'Jump', goal: 'g', check: 'npm test', scope: ['src/**', text] }), 'scope'],
  ['task.add', (text) => ({ title: 'Jump', goal: 'g', check: 'npm test', protect: [text] }), 'protected paths'],
  ['task.edit', (text) => ({ taskId: 'T1', title: text }), 'title'],
  ['task.edit', (text) => ({ taskId: 'T1', goal: text }), 'goal'],
  ['task.edit', (text) => ({ taskId: 'T1', accept: [text] }), 'acceptance criteria'],
  ['task.edit', (text) => ({ taskId: 'T1', scope: [text] }), 'scope'],
  ['task.edit', (text) => ({ taskId: 'T1', protect: [text] }), 'protected paths'],
  ['goal.set', (text) => ({ text }), 'goal'],
]

const NAMED: [string, string][] = [
  ['Start from /home/u/game/src/player.gd.', 'the project repository (/home/u/game)'],
  ['Never open /home/u/game/.ratchet/tasks.', 'the state directory (/home/u/game/.ratchet)'],
  ['Copy what is in foo/.ratchet/x.', '"/.ratchet"'],
  ['Mirror the HeldOut tests.', '"HeldOut"'],
]

describe('§7.6: text that reaches an agent is refused when it names what gets a worker stopped', () => {
  it.each(FIELDS)('%s refuses text in its field (%#)', (action, params, field) => {
    const refuse = actionDef(action).refuse
    expect(refuse, `${action} has no refusal`).toBeDefined()
    for (const [text, named] of NAMED) {
      expect(refuse?.(params(text) as never, project, {}), `${action} ${field}: ${text}`).toEqual([
        `The ${field} names ${named}. An agent that repeats it is stopped at once; describe it another way.`,
      ])
    }
    expect(refuse?.(params('Make the jump feel snappier, like in src/player.gd.') as never, project, {})).toEqual([])
    // A project reached through a symlink: its real path is refused too, as Ratchet's monitor matches it.
    const real = refuse?.(params('Start from /data/game/src/player.gd.') as never, project, { repo: ['/data/game'] })
    expect(real, `${action} ${field}: real path`).toEqual([
      `The ${field} names the project repository (/data/game). An agent that repeats it is stopped at once; describe it another way.`,
    ])
  })
})
