/**
 * Unit tests for the focused brief layout (docs/QUALITY.md section Q7): the task first, and of the
 * project only what binds this task.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { ENDING_TEXT, GOAL_KEEP, GUIDED_REPORT_TEXT, RULES_TEXT, focusGoal, renderBrief, renderFocusedBrief, taskView, wholeGoalText, workerBrief } from '../../src/brief.mjs'
import { missionBriefFor } from '../../src/mission.mjs'
import { cleanup, makeProject } from '../helpers/unit-project.mjs'

after(cleanup)

const section = (heading, chars) => `## ${heading}\n\n${heading.toUpperCase()}-TOKEN ${'lorem ipsum '.repeat(Math.ceil(chars / 12))}\n`
/** A goal shaped like a long product brief: an opening, many product sections, two that bind every task. */
const GOAL = [
  '# Product brief\n\nOPENING-TOKEN A side-scrolling platformer about a river otter.\n',
  section('Levels', 9000),
  '### Jungle\n\nJUNGLE-TOKEN trees and vines.\n',
  section('Enemies', 9000),
  '## Constraints\n\n- CONSTRAINT-TOKEN runs at 60 frames per second on the target machine.\n\n### Performance rules\n\n- SUBSECTION-TOKEN no frame over 20 ms.\n',
  section('Art direction', 9000),
  '## Non-goals\n\n- NONGOAL-TOKEN no multiplayer.\n',
  section('Audio', 9000),
].join('\n')

test('focusGoal keeps the opening and every binding section whole, and names the rest', () => {
  const { text, omitted } = focusGoal(GOAL)
  for (const token of ['OPENING-TOKEN', 'CONSTRAINT-TOKEN', 'SUBSECTION-TOKEN', 'NONGOAL-TOKEN']) assert.ok(text.includes(token), token)
  for (const token of ['LEVELS-TOKEN', 'JUNGLE-TOKEN', 'ENEMIES-TOKEN', 'ART DIRECTION-TOKEN', 'AUDIO-TOKEN']) assert.equal(text.includes(token), false, token)
  assert.deepEqual(omitted, ['Levels', 'Jungle', 'Enemies', 'Art direction', 'Audio'])
  assert.ok(text.length < 1500, `a 36 KB goal is carried in ${text.length} characters`)
  assert.ok(text.indexOf('CONSTRAINT-TOKEN') < text.indexOf('NONGOAL-TOKEN'), 'in the order of the goal')
})

test('focusGoal copies a binding section verbatim, however long, and cuts only the opening', () => {
  const rules = `## Rules\n\n${'- RULE-LINE do not do this.\n'.repeat(400)}`
  const long = `# Goal\n\n${'opening words '.repeat(200)}\n\n${rules}`
  const { text, omitted } = focusGoal(long)
  assert.ok(text.includes(rules.trimEnd()), 'the whole rules section, not a summary of it')
  assert.match(text, /\[this section continues in the whole project brief\]/)
  assert.deepEqual(omitted, [])
})

test('focusGoal: a goal without headings is kept as it is; a # inside a code fence is not a heading', () => {
  assert.deepEqual(focusGoal('Make the tests pass.\n'), { text: 'Make the tests pass.', omitted: [] })
  assert.deepEqual(focusGoal(''), { text: '', omitted: [] })
  const fenced = '# Goal\n\nintro\n\n## Constraints\n\n```sh\n# not a heading\n## Levels\n```\nCONSTRAINT-TOKEN\n\n## Levels\n\nlevels\n'
  const { text, omitted } = focusGoal(fenced)
  assert.ok(text.includes('# not a heading') && text.includes('CONSTRAINT-TOKEN'))
  assert.deepEqual(omitted, ['Levels'])
})

test('the headings that bind every task', () => {
  for (const heading of ['Constraints', 'Hard constraint', 'Non-goals', 'Nongoals', 'Out of scope', 'Not in scope', 'Exclusions', 'What we must not do', 'Never', 'Rules', 'Principles', 'Definition of done', 'Quality bar']) {
    assert.ok(GOAL_KEEP.test(heading), heading)
  }
  for (const heading of ['Levels', 'Art direction', 'Audio', 'Overruled ideas', 'Schedule']) assert.equal(GOAL_KEEP.test(heading), false, heading)
})

const VIEW = taskView({
  id: 'T0068', title: 'Teach moving-log crossings', goal: 'TASK-GOAL-TOKEN the player can ride a log', acceptance: ['a log carries the player'],
  check: { cmd: 'node test/logs.test.mjs' }, contract: { files: ['test/logs.test.mjs'] }, extraChecks: [], protected: ['test/**'], scope: ['game/**'],
})
const INPUT = {
  rules: RULES_TEXT, task: VIEW, commands: { setup: '', regression: 'npm test' }, goal: GOAL,
  context: '\n\n## Requirements this task serves (authoritative)\n{"R19":"REQUIREMENT-TOKEN"}', decisions: 'DECISIONS-TOKEN', lessons: 'LESSONS-TOKEN',
  feedback: { present: false, text: 'FEEDBACK-TOKEN' }, extras: ['## Advice for this attempt\n\nADVICE-TOKEN', '## Budget\n\nBUDGET-TOKEN'],
  whole: { path: '/work/io/T0068.a1/project-brief.md', chars: 65431 },
}

test('renderFocusedBrief: on a 36 KB goal the task starts within the first 2 KB and the brief stays small', () => {
  const brief = renderFocusedBrief(INPUT)
  const classic = renderBrief({ goal: GOAL, decisions: 'DECISIONS-TOKEN', lessons: 'LESSONS-TOKEN', task: VIEW, commands: INPUT.commands, feedback: INPUT.feedback })
  assert.ok(brief.indexOf('TASK-GOAL-TOKEN') < 2000, `the task starts at ${brief.indexOf('TASK-GOAL-TOKEN')}`)
  assert.ok(classic.indexOf('TASK-GOAL-TOKEN') > 36000, 'the classic layout puts the whole goal first')
  assert.ok(brief.length < 8000, `${brief.length} characters`)
  assert.ok(classic.length > 38000)
})

test('renderFocusedBrief: the order is rules, task, feedback, advice and budget, project, decisions, lessons, ending, reminder', () => {
  const brief = renderFocusedBrief(INPUT)
  const order = ['You are a worker in an unattended run', '## 1. Your task', 'TASK-GOAL-TOKEN', 'FEEDBACK-TOKEN', 'ADVICE-TOKEN', 'BUDGET-TOKEN', '## 2. What the project requires of this task',
    'OPENING-TOKEN', 'CONSTRAINT-TOKEN', 'NONGOAL-TOKEN', 'REQUIREMENT-TOKEN', 'not copied here: Levels; Jungle; Enemies; Art direction; Audio.', '/work/io/T0068.a1/project-brief.md', '## 3. Standing decisions', 'DECISIONS-TOKEN',
    'LESSONS-TOKEN', '## How to end', '## Your task, once more']
  let at = -1
  for (const mark of order) {
    const next = brief.indexOf(mark, at + 1)
    assert.ok(next > at, `"${mark}" comes after the mark before it`)
    at = next
  }
  assert.ok(brief.includes(ENDING_TEXT))
  assert.ok(brief.trimEnd().endsWith('T0068: Teach moving-log crossings. It is done when `node test/logs.test.mjs` passes on the files in this working directory.'))
  assert.match(brief, /The whole project brief \(65431 characters\) is in the file/)
})

test('renderFocusedBrief: without feedback, extras, lessons or a whole-brief file those parts are absent', () => {
  const brief = renderFocusedBrief({ ...INPUT, feedback: null, extras: [], lessons: null, whole: null, context: '' })
  for (const absent of ['Feedback from the previous attempt', 'Advice for this attempt', '## Budget', 'Lessons from earlier work', 'The whole project brief']) {
    assert.equal(brief.includes(absent), false, absent)
  }
  assert.match(renderFocusedBrief({ ...INPUT, decisions: '' }), /No human decisions are recorded yet\./)
})

test('renderFocusedBrief: a try that can be given guidance while it runs gets the same section and ending as the classic layout (section 11.5)', () => {
  // The merge of main into the core-engine work: the channel reached only the classic renderer.
  const brief = renderFocusedBrief({ ...INPUT, channel: { code: 'K7Q2-M9XD', preset: 'claude' } })
  const at = (needle) => brief.indexOf(needle)
  assert.ok(at('## 1. Your task') < at('## Guidance during this try') && at('## Guidance during this try') < at('FEEDBACK-TOKEN'), 'after the task, before the feedback')
  assert.ok(brief.includes('Guidance from the operator (G<number>). Try code: K7Q2-M9XD.'))
  assert.ok(at('## How to end') < at(GUIDED_REPORT_TEXT) && at(GUIDED_REPORT_TEXT) < at('## Your task, once more'), 'the guided ending')
  const plain = renderFocusedBrief(INPUT)
  assert.equal(plain.includes('Guidance during this try'), false)
  assert.equal(plain.includes(GUIDED_REPORT_TEXT), false)
  assert.ok(plain.includes(ENDING_TEXT))
})

const REQUIREMENTS = {
  logs: { source: 'Logs carry the player.', disposition: 'required', acceptance: ['a log carries the player'], checks: [], terms: [] },
  boss: { source: 'A boss fight.', disposition: 'required', acceptance: ['BOSS-TOKEN the boss has three phases'], checks: [], terms: [] },
  'no-gamepad': { source: 'Do not add gamepad support.', disposition: 'excluded', acceptance: [], checks: [], terms: ['gamepad'] },
  'no-online': { source: 'No online features.', disposition: 'excluded', acceptance: [], checks: [], terms: ['online'] },
}
const missionCtx = (enforce) => ({ config: { mission: { enforce, requirements: REQUIREMENTS, minimumHours: 0 } } })

test('missionBriefFor: the requirements the task cites and every exclusion; nothing of other tasks', () => {
  const text = missionBriefFor(missionCtx(true), { requirements: ['logs', 'unknown-id'] })
  assert.ok(text.includes('a log carries the player'))
  assert.ok(text.includes('Do not add gamepad support.') && text.includes('No online features.'), 'every exclusion, cited or not')
  assert.equal(text.includes('BOSS-TOKEN'), false, 'a requirement of another task')
  assert.match(text, /The approved index has 4 requirements/)
  const none = missionBriefFor(missionCtx(true), {})
  assert.ok(none.includes('No online features.'), 'a task that cites nothing still gets the exclusions')
  assert.equal(missionBriefFor(missionCtx(false), { requirements: ['logs'] }), '')
})

test('workerBrief: classic by default; focused when configured, with the path of the whole brief', async () => {
  const project = await makeProject()
  writeFileSync(project.ctx.paths.goal(), GOAL)
  project.ctx.integrity.write(project.ctx.paths.decisions(), 'DECISIONS-TOKEN\n')
  const task = project.task({ id: 'A', title: 'A-TITLE', goal: 'TASK-GOAL-TOKEN', acceptance: ['value is new'] })

  const classic = workerBrief(project.ctx, { task })
  assert.ok(classic.includes('LEVELS-TOKEN') && classic.includes('## 3. Your task'))
  assert.ok(classic.indexOf('TASK-GOAL-TOKEN') > 36000)

  const ctx = Object.freeze({ ...project.ctx, config: { ...project.ctx.config, brief: { ...project.ctx.config.brief, layout: 'focused' } } })
  const focused = workerBrief(ctx, { task, goalFile: '/work/io/A.a1/project-brief.md' })
  assert.ok(focused.indexOf('TASK-GOAL-TOKEN') < 2000)
  assert.equal(focused.includes('LEVELS-TOKEN'), false)
  for (const token of ['CONSTRAINT-TOKEN', 'NONGOAL-TOKEN', 'DECISIONS-TOKEN', '/work/io/A.a1/project-brief.md']) assert.ok(focused.includes(token), token)
  assert.ok(focused.length < classic.length / 4, `${focused.length} against ${classic.length}`)
  assert.equal(workerBrief(ctx, { task }).includes('The whole project brief'), false, 'no path given, none named')

  const whole = wholeGoalText(ctx)
  assert.ok(whole.includes('LEVELS-TOKEN') && whole.includes('AUDIO-TOKEN'), 'the file beside the brief holds everything')
  assert.equal(whole.includes(ctx.stateDir), false)
})
