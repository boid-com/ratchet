/**
 * The journal events of the flow packages (docs/FLOW.md): kept in `FLOW_EVENT_FIELDS`, apart from DESIGN.md's
 * table; their required fields are enforced like the others; each is documented in FLOW.md.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { EVENT_FIELDS, FLOW_EVENT_FIELDS, createJournal } from '../../src/journal.mjs'

test('no event type is in both tables', () => {
  assert.deepEqual(Object.keys(FLOW_EVENT_FIELDS).filter((type) => Object.hasOwn(EVENT_FIELDS, type)), [])
  assert.ok(Object.keys(FLOW_EVENT_FIELDS).length > 0)
})

test('append requires the fields of a flow event, as it does for the others', () => {
  const lines = []
  const journal = createJournal({
    paths: { journalDir: () => '/nonexistent', journal: () => '/nonexistent/journal.jsonl', journalRotated: () => '/nonexistent/x' },
    integrity: { journalAppend: (makeLine) => lines.push(makeLine(lines.length + 1)) },
    clock: { iso: () => '2026-11-19T00:00:00.000Z' },
  })
  for (const [type, fields] of Object.entries(FLOW_EVENT_FIELDS)) {
    const complete = Object.fromEntries(fields.map((name) => [name, null]))
    assert.equal(journal.append(type, complete).type, type)
    for (const missing of fields) {
      const { [missing]: _, ...partial } = complete
      assert.throws(() => journal.append(type, partial), new RegExp(`requires the field ${missing}`), `${type} without ${missing}`)
    }
  }
})

test('every flow event is documented in FLOW.md with its required fields', () => {
  const flow = readFileSync(fileURLToPath(new URL('../../docs/FLOW.md', import.meta.url)), 'utf8')
  for (const [type, fields] of Object.entries(FLOW_EVENT_FIELDS)) {
    const row = flow.split('\n').find((line) => line.startsWith(`| \`${type}\` |`))
    assert.ok(row !== undefined, `FLOW.md has a row for ${type}`)
    for (const name of fields) assert.ok(row.includes(`\`${name}\``), `the row of ${type} names ${name}`)
  }
})
