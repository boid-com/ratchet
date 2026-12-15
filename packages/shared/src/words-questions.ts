/** Question titles, evidence summaries and actions available to the operator. */
import type { ExplainedQuestionKind, Question, QuestionFacts, QuestionKind, QuestionLane } from './entities/core.ts'

/** What a question is about, by kind (`serve.mjs` QUESTION_WORDS). */
export const QUESTION_KIND_WORDS: Readonly<Record<QuestionKind, string>> = {
  'task-failed': 'A task failed every try',
  'task-blocked': 'A task needs operator attention',
  'verify-disputed': 'The reviewer and the worker disagree',
  infra: 'Something in the setup or on a machine is broken',
  audit: 'The project review found a problem',
  plan: 'Planning keeps failing',
  canary: 'The reviewer missed a planted mistake',
  integrity: "ratchet's own records were changed from outside",
  'crash-loop': 'ratchet keeps crashing',
  'no-progress': 'Many tries in a row failed',
  'contract-conflict': "A task's test files clash with the current version",
  sync: 'Bringing in your main branch did not work',
  'task-too-large': 'A task is too big and could not be split',
  'test-fix': "A repair to a task's test waits for approval",
  flaky: 'A check fails now and then',
  ambiguity: 'The reviewer found the task unclear',
  'goal-claim': 'The planner says the goal is met',
  'check-missing': "A task's check needs test files that are not there yet",
  'plan-refused': "None of the planner's tasks could be admitted",
  'foreign-set-aside': 'Work no task made was taken out of the finished work',
  'client-question': 'A product question for you',
  'plan-review': 'The product plan waits for your approval',
  'element-review': 'A preview is ready for your review',
  unknown: 'An issue for the run operator',
}

/**
 * RS-3: what a question of the flow packages' kinds means, in plain words, under its title (checked against
 * the vendored Ratchet: `plan-refusals.mjs`, `batch.mjs` setAside, `goal-claim.mjs`, `verifier.mjs`).
 */
export const QUESTION_EXPLAIN_WORDS: Readonly<Record<ExplainedQuestionKind, string>> = {
  'plan-refused':
    'The planner wrote tasks, and Ratchet refused every one before any work began, plan after plan. Each plan was shown why the ones before it were refused.',
  'foreign-set-aside':
    'The full suite failed, and the cause lies in commits no task made (a commit by hand, another tool). Ratchet took them out of the finished work and keeps them on a branch of their own.',
  'goal-claim':
    'The planner proposed no task while no other task was left to run: it says the goal is met. Nothing is broken; the requirement audit checked the claim.',
  ambiguity:
    'The reviewer could not decide something from the task as it is written. Your answer becomes a ruling about this task.',
}

/**
 * RS-3: the second sentence of a question's summary, from its facts (ruling 14: summaries are rule-based
 * templates per kind). Ratchet's own suggestion for these kinds starts with a command; this says what
 * happened. Null for an ambiguity, whose summary is the reviewer's own question, and for work no task made, whose
 * heading says it (`questionHeading`).
 */
export function questionFactsSentence(facts: QuestionFacts): string | null {
  switch (facts.kind) {
    case 'plan-refused':
      return facts.count === 1
        ? 'One plan admitted nothing: Ratchet refused every task it proposed.'
        : `${facts.count} plans in a row admitted nothing: Ratchet refused every task they proposed.`
    case 'foreign-set-aside':
      return facts.setAside.length === 1
        ? 'A commit no task made broke the full suite; it was taken out and kept on a branch of its own.'
        : `${facts.setAside.length} commits no task made broke the full suite; they were taken out and kept on branches of their own.`
    case 'goal-claim':
      if (facts.audit === null) return 'The planner proposed no task; the requirement audit could not check the claim.'
      if (facts.gaps.length === 0)
        return 'The planner proposed no task, and the requirement audit found no requirement left that does not work.'
      return `The planner proposed no task, but the requirement audit found ${facts.gaps.length === 1 ? 'one requirement' : `${facts.gaps.length} requirements`} not working yet.`
    case 'ambiguity':
    case 'suite-foreign':
      return null
  }
}

/**
 * Ruling 39 (3): a question still open after the stop that asked it ended (`Question.causeEnded`: an integrity or
 * crash-loop question after `unhalt`, on a release that leaves it open) is shown as past, never as waiting: the
 * lead, the time it ended, the rest.
 */
export const QUESTION_PAST_WORDS = {
  lead: 'Past: the stop that asked this ended',
  rest: ', when the run was let go on (“ratchet unhalt”). Nothing waits on it; it is still open in Ratchet’s records, and an answer closes it.',
} as const

/**
 * Ruling 39 (3): a refused plan or a goal claim the run no longer stands on (planning resumed, or a later plan
 * admitted work) is never shown as waiting; it says so instead of `QUESTION_WAITS_WORDS`.
 */
export const QUESTION_NO_LONGER_WAITS_WORDS = 'Nothing waits on it now: planning goes on.'

/**
 * FL-20: on a release that can say set-aside work is not wanted (`integration discard`), a `foreign-set-aside`
 * question is answered by what happens to the work, never by an answer: Ratchet refuses `decide` while the work
 * waits (E_USAGE_SET_ASIDE) and closes the question itself once each piece is settled.
 */
export const SET_ASIDE_SETTLES_WORDS =
  'This question is not answered with words while the work waits: it closes by itself once each piece is brought back, given to a task, or said to be not wanted.'

/** FL-20: the heading of one piece of set-aside work on its question's card; its commit and branch follow. */
export const SET_ASIDE_PIECE_WORDS = 'Kept on its own branch:'

/** RS-3: who must act, and whether anything waits for the answer. */
export const QUESTION_WAITS_WORDS: Readonly<
  Record<ExplainedQuestionKind, { readonly waits: boolean; readonly words: string }>
> = {
  'plan-refused': {
    waits: true,
    words: 'Waits for you: automatic planning stops until you answer. The tasks already planned go on.',
  },
  'foreign-set-aside': { waits: false, words: 'Nothing waits for your answer: the run goes on without that work.' },
  'goal-claim': { waits: true, words: 'Waits for you: automatic planning stops until you answer.' },
  ambiguity: { waits: false, words: 'Nothing waits for your answer: the task goes on as the reviewer judged it.' },
}

/** One way to end a question (RS-3): what to do, in words, and the command that does it, to copy. */
export interface QuestionRemedyWords {
  readonly words: string
  /** The command, with `<…>` for what the person fills in; `<commit>` is each commit set aside. */
  readonly command?: string
}

/** RS-3: what ends a question of these kinds. Answering is the card's own Answer; the rest are commands to copy. */
export const QUESTION_REMEDY_WORDS: Readonly<Record<ExplainedQuestionKind, readonly QuestionRemedyWords[]>> = {
  'plan-refused': [
    { words: 'Tell the planner what it keeps getting wrong: answer this question. The next plan reads your answer.' },
    {
      words: 'Or run one plan now, told what to do instead (Steer, Roles, does the same):',
      command: 'ratchet plan --guidance "<what to do instead>"',
    },
    { words: 'Or let planning go on without an answer; the refused tasks stay refused:', command: 'ratchet resume' },
  ],
  'foreign-set-aside': [
    {
      words:
        'If that work belongs with the finished work, repair what it breaks, then bring it back; it is checked first:',
      command: 'ratchet integration adopt <commit>',
    },
    {
      words: 'If it adds test files for work not built yet, give them to their task:',
      command: 'ratchet task contract <task> --contract-ref <commit>',
    },
    { words: 'Otherwise, answer to close this question.' },
  ],
  'goal-claim': [
    { words: 'If something is missing, say what: answer this question. The next plan reads your answer.' },
    { words: 'If the goal is met, pause the run (Pause, on this page, does the same):', command: 'ratchet pause' },
    { words: 'The audit that checked the claim:', command: 'ratchet audit requirements --show last' },
  ],
  ambiguity: [{ words: 'Answer this question: your answer is a ruling about this task.' }],
}

/** Lane R's RS38-L1: a question whose facts name work no task made as the suite's cause says so, whatever its kind. */
export const FOREIGN_CAUSE_WORDS = 'The full test suite fails on work no task made'

/** What a question is about, as its heading says it: its kind's words, unless its facts say otherwise (RS38-L1). */
export function questionHeading(question: Pick<Question, 'kind' | 'facts'>): string {
  return question.facts?.kind === 'suite-foreign' ? FOREIGN_CAUSE_WORDS : QUESTION_KIND_WORDS[question.kind]
}

/** The two lanes of questions (NOW-2). */
export const QUESTION_LANE_WORDS: Readonly<Record<QuestionLane, string>> = {
  you: 'For you',
  operator: 'Technical issues',
}
