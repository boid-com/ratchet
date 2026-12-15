/**
 * Acceptance tests for docs/QUALITY.md section Q7 (the focused brief), through the CLI with a scripted
 * worker: what the worker is actually given, and that the whole project brief is where the brief says.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { agent, cleanup, initProject, makeRepo, notes, prompts } from '../helpers/kit.mjs'

after(() => cleanup())

const filler = (name) => `## ${name}\n\n${name.toUpperCase()}-TOKEN ${'details of this area of the product. '.repeat(300)}\n`
const GOAL = [
  '# Calculator\n\nOPENING-TOKEN a small calculator library.\n',
  filler('Trigonometry'),
  filler('Statistics'),
  '## Constraints\n\n- CONSTRAINT-TOKEN no dependency may be added.\n',
  filler('Plotting'),
  '## Non-goals\n\n- NONGOAL-TOKEN no command line interface.\n',
].join('\n')

const FILES = { 'src/add.mjs': 'export const add = (a, b) => a - b\n', 'test/check-add.mjs': "import { add } from '../src/add.mjs'\nif (add(2, 3) !== 5) process.exit(1)\n" }
/** Fixes the task, and notes whether the file the brief names can be read and what it holds. */
const WORKER = `
const named = /is in the file (\\S+)\\. Read it only/.exec(prompt)
if (named) {
  const whole = fs.readFileSync(named[1], 'utf8')
  note('whole', JSON.stringify({ chars: whole.length, hasPlotting: whole.includes('PLOTTING-TOKEN'), hasConstraint: whole.includes('CONSTRAINT-TOKEN') }))
}
write('src/add.mjs', 'export const add = (a, b) => a + b\\n')
`

function project(layout) {
  const repo = makeRepo({ files: FILES })
  initProject(repo, {
    config: {
      roles: { worker: ['w'] },
      runners: { w: agent(repo, 'w', WORKER) },
      project: { protected: ['test/**'] },
      brief: { goalMaxChars: 100000, ...(layout ? { layout } : {}) },
    },
  })
  // A goal this long needs the raised limit, so it is approved after the configuration is in place.
  writeFileSync(repo.state('GOAL.md'), GOAL)
  assert.equal(repo.run(['goal', 'approve']).code, 0)
  repo.run(['task', 'add', '--title', 'Fix add', '--goal', 'TASK-GOAL-TOKEN add returns the sum', '--check', 'node test/check-add.mjs', '--accept', 'add(2, 3) is 5'])
  repo.run(['tick'])
  return repo
}

test('focused: the worker gets the task first, the binding parts of the goal, and a readable file with the rest', () => {
  const repo = project('focused')
  assert.equal(repo.task('T0001').status, 'accepted')
  const [{ prompt }] = prompts(repo, 'w')
  assert.ok(prompt.indexOf('TASK-GOAL-TOKEN') < 2000, `the task starts at ${prompt.indexOf('TASK-GOAL-TOKEN')}`)
  assert.ok(prompt.length < 9000, `${prompt.length} characters`)
  for (const token of ['OPENING-TOKEN', 'CONSTRAINT-TOKEN', 'NONGOAL-TOKEN']) assert.ok(prompt.includes(token), token)
  for (const token of ['TRIGONOMETRY-TOKEN', 'STATISTICS-TOKEN', 'PLOTTING-TOKEN']) assert.equal(prompt.includes(token), false, token)
  assert.match(prompt, /not copied here: Trigonometry; Statistics; Plotting\./)
  assert.ok(prompt.trimEnd().endsWith('T0001: Fix add. It is done when `node test/check-add.mjs` passes on the files in this working directory.'))

  const [whole] = notes(repo, 'w', 'whole').map((line) => JSON.parse(line))
  assert.deepEqual([whole.hasPlotting, whole.hasConstraint], [true, true], 'the file the brief names holds the whole project brief')
  assert.ok(whole.chars > 30000)
  assert.equal(prompt.includes(repo.state()), false, 'the path it names is not in the state directory')
  assert.equal(readFileSync(repo.state('evidence', 'T0001', '1', 'brief.md'), 'utf8'), prompt, 'the stored brief is what the worker received')
})

test('classic, the default: the whole goal comes first and no file is named', () => {
  const repo = project(null)
  assert.equal(repo.task('T0001').status, 'accepted')
  const [{ prompt }] = prompts(repo, 'w')
  assert.ok(prompt.indexOf('TASK-GOAL-TOKEN') > 30000)
  assert.ok(prompt.includes('PLOTTING-TOKEN'))
  assert.equal(prompt.includes('The whole project brief'), false)
  assert.deepEqual(notes(repo, 'w', 'whole'), [])
})
