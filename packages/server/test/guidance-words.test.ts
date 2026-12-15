/**
 * The worker's own words about the operator's messages (follow-up item 4): which sentences are quoted under
 * which message, and that nothing is quoted when the worker said nothing about it.
 */
import type { AgentEvent } from '@ratchet-ui/shared'
import { describe, expect, it } from 'vitest'
import { guidanceWords, sentences } from '../src/runs/guidance-words.ts'

let seq = 0
function message(role: 'assistant' | 'user', origin: 'model' | 'operator' | 'brief', text: string): AgentEvent {
  seq += 1
  return {
    id: `e${seq}`,
    run: 'B.a1.worker',
    source: 'claude-stream',
    seq,
    part: 0,
    ts: null,
    tsObserved: null,
    turn: null,
    step: null,
    parentCallId: null,
    truncated: false,
    cut: 0,
    kind: 'message',
    role,
    origin,
    sourceKind: null,
    fixed: null,
    text,
    chars: text.length,
  } as AgentEvent
}
const said = (text: string) => message('assistant', 'model', text)
const operator = (id: string, text: string, code: string | null = 'K7QX-3MPA') =>
  message(
    'user',
    'operator',
    `Guidance from the operator (${id}).${code === null ? '' : ` Try code: ${code}. It comes from your operator through Ratchet.`} It does not change this task's acceptance statements or checks.\n\n${text}`,
  )

describe('the worker’s own words about the operator’s messages (follow-up item 4)', () => {
  it('splits text into sentences as a reader would', () => {
    expect(sentences('First one. Second one?\n- Third, a list item!\n\n> Quoted line')).toEqual([
      'First one.',
      'Second one?',
      'Third, a list item!',
      'Quoted line',
    ])
  })

  it('quotes the sentences after a delivery that name it, by id, code or as the operator’s guidance; nothing before it', () => {
    const events = [
      said('I will read the guidance section of the brief first.'),
      operator('G1', 'Add a comment line at the top of src/add.mjs.'),
      said('Running the check now. The check passes.'),
      said('Following your guidance (G1), I added the comment line at the top. Nothing else changed.'),
      said('Done: the operator asked for a comment and it is there.'),
    ]
    expect(guidanceWords(events)).toEqual([
      {
        guidanceId: 'G1',
        quotes: [
          { eventId: events[3]?.id, text: 'Following your guidance (G1), I added the comment line at the top.' },
          { eventId: events[4]?.id, text: 'Done: the operator asked for a comment and it is there.' },
        ],
        more: 0,
      },
    ])
  })

  it('gives a sentence that names one message to that message, and an unnamed one to the newest delivered', () => {
    const events = [
      operator('G1', 'Prefer a plain loop.'),
      operator('G2', 'Also handle an empty list.', 'K7QX-3MPA'),
      said('G1 asked for a plain loop; I kept the reduce because the check is about speed.'),
      said('About the operator’s second message: the empty list now returns 0.'),
      said('The message with code K7QX-3MPA is from my operator.'),
    ]
    const words = guidanceWords(events)
    expect(words.map((w) => [w.guidanceId, w.quotes.map((q) => q.eventId)])).toEqual([
      // The code is the try's, carried by both messages: the sentence that names it is quoted under each.
      ['G1', [events[2]?.id, events[4]?.id]],
      ['G2', [events[3]?.id, events[4]?.id]],
    ])
  })

  it('quotes nothing when the worker said nothing about it, and never the operator’s own text', () => {
    const events = [operator('G3', 'Use the operator guidance wisely.'), said('Writing the file. The check passes.')]
    expect(guidanceWords(events)).toEqual([{ guidanceId: 'G3', quotes: [], more: 0 }])
  })

  it('keeps the first and the last two of many, says how many more, and cuts a very long sentence', () => {
    const events = [
      operator('G1', 'Write it in one go.', null),
      ...Array.from({ length: 6 }, (_, i) => said(`Note ${i + 1} on the guidance.`)),
      said(`About the guidance: ${'very '.repeat(100)}long.`),
    ]
    const [words] = guidanceWords(events)
    expect(words?.quotes.map((q) => q.text.slice(0, 22))).toEqual([
      'Note 1 on the guidance',
      'Note 6 on the guidance',
      'About the guidance: ve',
    ])
    expect(words?.more).toBe(4)
    expect(words?.quotes.at(-1)?.text.endsWith('…')).toBe(true)
    expect(words?.quotes.at(-1)?.text.length).toBeLessThanOrEqual(321)
  })
})
