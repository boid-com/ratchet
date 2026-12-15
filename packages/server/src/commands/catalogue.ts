/**
 * The action catalogue (ARCHITECTURE §7.2): every action this interface can take, the one Ratchet CLI
 * invocation it maps to, whether it takes the supervisor lock, the capability it needs and what it says to
 * the user before it runs. The REST API accepts nothing else. Parameter schemas live in the shared
 * contract (`ACTION_PARAMS`), so the browser validates with the same rules.
 *
 * SEC-3: nothing here accepts work, skips a gate or bypasses the reviewer. `config.set` takes only the
 * allow-listed keys; no action maps to `trust`, `tick`, `canary` or `--unprotected`, and of `timer` only the
 * schedule's own `install` and `uninstall` (SET-4) are reached (the test enumerates every invocation against
 * that deny-list). Of `discovery` only the user's own
 * decisions are offered (answer, approve the plan, accept a preview or request changes: ruling 14); Ratchet
 * itself refuses an acceptance when a technical check failed, so none of them is an "accept anyway".
 */
import {
  type ActionName,
  type ActionParams,
  type CapabilityName,
  type CommandResult,
  type CommandTarget,
  type DirectiveKind,
  directiveProblems,
  type LockClass,
  SETTING_SPECS,
  type TrespassSpellings,
  trespassSpans,
} from '@ratchet-ui/shared'
import { lintGuidance } from '../guidance/lint.ts'
import type { RatchetCall, RatchetProject } from '../ratchet/cli.ts'
import { REDACTED } from '../redact.ts'

/** What an invocation may ask of the queue while it is built. */
export interface InvokeContext {
  /** The actor, `ui:<name>` (ruling 24). */
  readonly actor: string
  /** Store `content` in a file of the server's own data directory and return its path (for `--file`). */
  file(content: string): string
}

export interface ActionDef<A extends ActionName> {
  readonly label: string
  readonly lock: LockClass
  readonly capability: CapabilityName | null
  /**
   * The capability these parameters need instead, where it depends on them: an option of `config.set` that
   * only newer releases know (a release refuses a configuration with a key it does not know; RS-3).
   */
  needs?(params: ActionParams<A>): CapabilityName | null
  readonly confirm: boolean
  readonly consequence: string
  /** The entities the command concerns (ordering, staleness, pending state in views). */
  targets(params: ActionParams<A>): CommandTarget[]
  invoke(params: ActionParams<A>, context: InvokeContext): RatchetCall
  /** The parameters as they may be shown and kept in the audit log (D2.7). Default: as given. */
  redact?(params: ActionParams<A>): Record<string, unknown>
  /** The result as it may be shown and kept (D2.7). Default: as Ratchet answered. */
  redactResult?(result: CommandResult, params: ActionParams<A>): CommandResult
  /**
   * Why this project must not be sent these parameters, checked before the command is stored (ARCHITECTURE
   * §9.5: text that names the repository, the state directory, `/.ratchet` or `heldout`, under any of
   * `spellings` too). Empty: allowed.
   */
  refuse?(
    params: ActionParams<A>,
    project: Pick<RatchetProject, 'repo' | 'stateDir'>,
    spellings: TrespassSpellings,
  ): string[]
}

export type Catalogue = { readonly [A in ActionName]: ActionDef<A> }

const project = (): CommandTarget[] => [{ kind: 'project', id: null }]
const task = (id: string): CommandTarget[] => [{ kind: 'task', id }]
const tasks = (ids: readonly string[]): CommandTarget[] => ids.map((id) => ({ kind: 'task', id }))
/** One of Ratchet's own decisions for the user, under the id Ratchet gives it (`attention.userDecisions`). */
const decision = (id: string): CommandTarget[] => [{ kind: 'question', id: `discovery:${id}` }]
/**
 * Text that briefs include must not name what gets a worker killed, nor carry a part the server hid as a
 * secret (DIR-3; lane G). The size limit is the editor's to enforce: it depends on the project's settings.
 */
const briefText =
  (kind: DirectiveKind) =>
  (
    params: { text: string },
    project: Pick<RatchetProject, 'repo' | 'stateDir'>,
    spellings: TrespassSpellings,
  ): string[] =>
    directiveProblems(kind, params.text, project, Number.POSITIVE_INFINITY, spellings).map((problem) => problem.message)
/**
 * Text that reaches an agent's prompt (PRODUCT §7.6, ARCHITECTURE §9.5): an answer (appended to the standing
 * decisions every brief includes), a task's brief, the goal, the product brief's client decisions and updates.
 * Ratchet stores it unchecked, so it is refused here when it names what the trespass monitor stops a worker for.
 */
const agentText =
  <P>(fields: (params: P) => Record<string, string | readonly string[] | undefined>) =>
  (params: P, project: Pick<RatchetProject, 'repo' | 'stateDir'>, spellings: TrespassSpellings): string[] =>
    Object.entries(fields(params)).flatMap(([field, value]) =>
      [value ?? []]
        .flat()
        .flatMap((text) =>
          trespassSpans(text, project, spellings).map(
            (span) =>
              `The ${field} names ${span.label.startsWith('the ') ? `${span.label} (${span.found})` : `"${span.found}"`}. ` +
              'An agent that repeats it is stopped at once; describe it another way.',
          ),
        ),
    )
/**
 * Guidance must not name what gets a worker killed (ARCHITECTURE §9.5): the trespass part of the guidance
 * check (Ratchet's own `task tell` rule; the guidance service also checks the task's held-out files and the
 * reviewer's work before it sends), else the check of text that briefs include (lane G: a path in another
 * spelling, a part the server hid as a secret). This holds for every way an action reaches the queue.
 */
const guidanceText = (
  text: string | undefined,
  project: Pick<RatchetProject, 'repo' | 'stateDir'>,
  spellings: TrespassSpellings,
): string[] => {
  if (text === undefined) return []
  const own = lintGuidance(text, {
    ...project,
    spellings,
    heldout: [],
    reviewerChecks: [],
    reviewerOutputs: [],
  }).refused
  return own.length > 0 ? own : briefText('lessons')({ text }, project, spellings)
}
/** `{ all: true }` never reaches an invocation: the queue resolves it first (ruling 23). */
const explicitIds = (params: { taskIds: string[] } | { all: true }): string[] => {
  if ('taskIds' in params) return params.taskIds
  throw new TypeError('an { all: true } action must be resolved to explicit ids before it is run')
}

export const CATALOGUE: Catalogue = {
  'question.answer': {
    label: 'Answer',
    lock: 'lock',
    capability: null,
    confirm: false,
    consequence:
      'Records your answer in the standing decisions, which every later brief includes, and closes the question. ' +
      '"Retry" returns the task to the queue; "withdraw" retires it; "apply fix" applies the proposed test fix.',
    refuse: agentText((p) => ({ answer: p.answer })),
    targets: (p) => [{ kind: 'question', id: p.questionId }],
    invoke: (p) => ({
      command: ['decide'],
      options: { retry: p.follow === 'retry', supersede: p.follow === 'withdraw', apply: p.follow === 'apply-fix' },
      positionals: [p.questionId, p.answer],
    }),
  },
  'discovery.answer': {
    label: 'Answer',
    lock: 'lock',
    capability: null,
    confirm: false,
    consequence:
      'Records your answer to this product question. The plan is drafted from your answers; an answer changed ' +
      'after a plan was approved puts the plan up for review again.',
    refuse: agentText((p) => ({ answer: p.answer })),
    targets: (p) => decision(p.questionId),
    invoke: (p) => ({ command: ['discovery', 'answer'], positionals: [p.questionId, p.answer] }),
  },
  'discovery.approve': {
    label: 'Approve the plan',
    lock: 'lock',
    capability: null,
    confirm: true,
    consequence:
      'Approves exactly the plan revision you were shown, with your words as the confirmation. It becomes the ' +
      'goal every task is measured against; work on its elements may then start.',
    targets: () => decision('plan'),
    invoke: (p) => ({ command: ['discovery', 'approve'], options: { revision: p.revision, confirm: p.confirmation } }),
  },
  'discovery.accept': {
    label: 'Accept the preview',
    lock: 'lock',
    capability: null,
    confirm: true,
    consequence:
      'Records that you looked at this preview and confirm every numbered review criterion. Ratchet refuses it ' +
      'when a technical check of the element failed or the preview is no longer the current one.',
    refuse: agentText((p) => ({ feedback: p.feedback })),
    targets: (p) => decision(p.elementId),
    invoke: (p) => ({
      command: ['discovery', 'accept'],
      options: { presentation: p.presentation, criterion: p.criteria.map(String), feedback: p.feedback },
      positionals: [p.elementId],
    }),
  },
  'discovery.feedback': {
    label: 'Request changes',
    lock: 'lock',
    capability: null,
    confirm: true,
    consequence:
      'Sends this element back with your words as a formal change request: its review is reopened, and ' +
      'everything that depends on the element is held back until you accept a new preview of it.',
    refuse: agentText((p) => ({ feedback: p.feedback })),
    targets: (p) => decision(p.elementId),
    invoke: (p) => ({
      command: ['discovery', 'feedback'],
      options: { presentation: p.presentation, feedback: p.feedback },
      positionals: [p.elementId],
    }),
  },
  'run.pause': {
    label: 'Pause',
    lock: 'no-lock',
    capability: null,
    confirm: false,
    consequence: 'Running agents finish what they are doing; nothing new starts until you resume.',
    targets: project,
    invoke: () => ({ command: ['pause'] }),
  },
  'run.resume': {
    label: 'Resume',
    lock: 'no-lock',
    capability: null,
    confirm: false,
    consequence: 'New work may start again at the next cycle. Also clears the no-progress notice and the retry caps.',
    targets: project,
    invoke: () => ({ command: ['resume'] }),
  },
  'run.stop': {
    label: 'Stop',
    lock: 'no-lock',
    capability: null,
    confirm: true,
    consequence:
      'Stops the supervisor at once: every running agent is killed within seconds and its try is recorded as interrupted. ' +
      'Nothing runs again until you restart.',
    targets: project,
    invoke: (p) => ({ command: ['halt'], positionals: [p.reason] }),
  },
  'run.restart': {
    label: 'Restart',
    lock: 'no-lock',
    capability: null,
    confirm: false,
    consequence: 'Lets the supervisor work again from its next cycle.',
    targets: project,
    invoke: () => ({ command: ['unhalt'] }),
  },
  'note.add': {
    label: 'Add note',
    lock: 'no-lock',
    capability: null,
    confirm: false,
    consequence: 'Leaves a note for operators. No agent ever reads notes.',
    targets: project,
    invoke: (p, c) => ({ command: ['note'], options: { from: c.actor }, positionals: [p.text] }),
  },
  'lessons.add': {
    label: 'Add lesson',
    lock: 'no-lock',
    capability: null,
    confirm: false,
    consequence: 'Every later worker brief includes the lessons (the first 2,000 characters).',
    targets: () => [{ kind: 'directives', id: 'lessons' }],
    refuse: briefText('lessons'),
    invoke: (p) => ({ command: ['lessons', 'add'], positionals: [p.text] }),
  },
  'lessons.set': {
    label: 'Save lessons',
    lock: 'no-lock',
    capability: null,
    confirm: false,
    consequence: 'Replaces the lessons every later worker brief includes (the first 2,000 characters).',
    targets: () => [{ kind: 'directives', id: 'lessons' }],
    refuse: briefText('lessons'),
    invoke: (p, c) => ({ command: ['lessons', 'set'], options: { file: c.file(p.text) } }),
  },
  'decisions.set': {
    label: 'Save decisions',
    lock: 'no-lock',
    capability: null,
    confirm: false,
    consequence: 'Replaces the standing decisions. Every later worker brief and plan includes them whole.',
    targets: () => [{ kind: 'directives', id: 'decisions' }],
    refuse: briefText('decisions'),
    invoke: (p, c) => ({ command: ['decisions', 'set'], options: { file: c.file(p.text) } }),
  },
  'schedule.start': {
    label: 'Start the schedule',
    lock: 'no-lock',
    capability: null,
    confirm: true,
    consequence:
      'Installs Ratchet’s timer for this project (a systemd user timer; a launchd agent on macOS): a cycle starts ' +
      'on its own every interval, unattended, until the schedule is stopped.',
    targets: project,
    invoke: (p) => ({ command: ['timer', 'install'], options: { interval: p.intervalSec } }),
  },
  'schedule.stop': {
    label: 'Stop the schedule',
    lock: 'no-lock',
    capability: null,
    confirm: true,
    consequence:
      'Removes Ratchet’s timer for this project: no cycle starts on its own any more. A cycle already running ' +
      'finishes; nothing is lost, and the schedule can be started again.',
    targets: project,
    invoke: () => ({ command: ['timer', 'uninstall'] }),
  },
  'config.set': {
    label: 'Change setting',
    lock: 'no-lock',
    capability: null,
    needs: (p) => SETTING_SPECS[p.key].capability ?? null,
    confirm: false,
    consequence: 'Applies from the next cycle; a cycle already running keeps its settings.',
    targets: (p) => [{ kind: 'config', id: p.key }],
    invoke: (p) => ({ command: ['config', 'set'], positionals: [p.key, JSON.stringify(p.value)] }),
    redact: (p) => ({ key: p.key, value: REDACTED }),
    redactResult: (result, p) => redactValue(result, p.value),
  },
  'task.add': {
    label: 'Add task',
    lock: 'lock',
    capability: null,
    confirm: false,
    consequence:
      'Ratchet runs the check on the current finished work; the task is admitted only if the check fails today. ' +
      'It waits for a running cycle to end.',
    refuse: agentText((p) => ({
      title: p.title,
      goal: p.goal,
      check: p.check,
      'acceptance criteria': p.accept,
      scope: p.scope,
      'protected paths': p.protect,
    })),
    targets: (p) => (p.id ? task(p.id) : project()),
    invoke: (p) => ({
      command: ['task', 'add'],
      options: {
        id: p.id,
        title: p.title,
        goal: p.goal,
        check: p.check,
        accept: p.accept,
        scope: p.scope,
        protect: p.protect,
        dep: p.deps,
        requirement: p.requirements,
        element: p.element,
        priority: p.priority,
        timeout: p.timeoutSec,
        'contract-ref': p.contractRef,
      },
    }),
  },
  'task.approve': {
    label: 'Approve',
    lock: 'lock',
    capability: null,
    confirm: false,
    consequence: 'Runs the admission check again and makes the proposed tasks ready to run.',
    targets: (p) => ('taskIds' in p ? tasks(p.taskIds) : project()),
    invoke: (p) => ({ command: ['task', 'approve'], positionals: explicitIds(p) }),
  },
  'task.withdraw': {
    label: 'Withdraw',
    lock: 'lock',
    capability: null,
    confirm: true,
    consequence: 'The task will not run. Tasks that depend on it are blocked and each asks a question.',
    targets: (p) => task(p.taskId),
    invoke: (p) => ({ command: ['task', 'reject'], positionals: [p.taskId] }),
  },
  'task.retry': {
    label: 'Retry',
    lock: 'lock',
    capability: null,
    confirm: false,
    consequence: 'Returns the failed or blocked task to the queue with its counters reset.',
    targets: (p) => task(p.taskId),
    invoke: (p) => ({ command: ['task', 'retry'], positionals: [p.taskId] }),
  },
  'task.replace': {
    label: 'Replace by accepted work',
    lock: 'lock',
    capability: null,
    confirm: true,
    consequence: 'Retires the task in favour of already accepted work; its dependants follow the replacement.',
    targets: (p) => tasks([p.taskId, p.replacementId]),
    invoke: (p) => ({ command: ['task', 'replace'], positionals: [p.taskId, p.replacementId] }),
  },
  'task.drop-check': {
    label: 'Drop reviewer check',
    lock: 'lock',
    capability: null,
    confirm: true,
    consequence:
      'Removes one check the reviewer added to this task. The task’s own check, the test suite and the reviewer still decide.',
    targets: (p) => task(p.taskId),
    invoke: (p) => ({ command: ['task', 'drop-check'], positionals: [p.taskId, p.checkId] }),
  },
  'review.acknowledge': {
    label: 'Acknowledge',
    lock: 'lock',
    capability: null,
    confirm: false,
    consequence: 'Marks the accepted work as looked at. Merging it into your main branch stays yours to do.',
    targets: (p) => ('taskIds' in p ? tasks(p.taskIds) : project()),
    invoke: (p) => ({ command: ['review', 'ack'], positionals: explicitIds(p) }),
  },
  'plan.run': {
    label: 'Plan now',
    lock: 'lock',
    capability: null,
    confirm: false,
    consequence: 'Runs the planner once (a frontier model call, charged to the day’s budget).',
    targets: () => [{ kind: 'planner', id: null }],
    invoke: () => ({ command: ['plan'] }),
  },
  'sync.run': {
    label: 'Bring in main',
    lock: 'lock',
    capability: null,
    confirm: true,
    consequence:
      'Merges your main branch into the finished-work branch behind the test suite; a conflict asks a question.',
    targets: project,
    invoke: () => ({ command: ['sync'] }),
  },
  // CORE-2: no-lock sealed writes (ruling 26; Ratchet's SPEC-ISSUES O-1), so they apply during a cycle.
  'task.priority': {
    label: 'Change priority',
    lock: 'no-lock',
    capability: 'task.priority',
    confirm: false,
    consequence:
      'Changes the order in which waiting tasks run (lower runs first), from the supervisor’s next choice on, even during a cycle. A try already running is not affected.',
    targets: (p) => task(p.taskId),
    invoke: (p) => ({ command: ['task', 'priority'], positionals: [p.taskId, String(p.priority)] }),
  },
  'task.edit': {
    label: 'Edit task',
    lock: 'no-lock',
    capability: 'task.edit',
    confirm: false,
    consequence:
      'The next try’s brief uses the new text, even if a cycle is running now. The check that proves the task does not change.',
    refuse: agentText((p) => ({
      title: p.title,
      goal: p.goal,
      'acceptance criteria': p.accept,
      scope: p.scope,
      'protected paths': p.protect,
    })),
    targets: (p) => task(p.taskId),
    invoke: (p) => ({
      command: ['task', 'edit'],
      options: {
        title: p.title,
        goal: p.goal,
        accept: p.accept,
        scope: p.scope,
        protect: p.protect,
        dep: p.deps && p.deps.length > 0 ? p.deps : undefined,
        'no-deps': p.deps !== undefined && p.deps.length === 0,
        requirement: p.requirements,
        priority: p.priority,
      },
      positionals: [p.taskId],
    }),
  },
  'task.hold': {
    label: 'Hold',
    lock: 'lock',
    capability: 'task.hold',
    confirm: false,
    consequence: 'The task does not start until you release it. It asks no question.',
    targets: (p) => task(p.taskId),
    invoke: (p) => ({ command: ['task', 'hold'], positionals: [p.taskId, p.reason] }),
  },
  'task.release': {
    label: 'Release',
    lock: 'lock',
    capability: 'task.hold',
    confirm: false,
    consequence: 'The held task returns to the queue with its try counters reset, as a retry does.',
    targets: (p) => task(p.taskId),
    invoke: (p) => ({ command: ['task', 'retry'], positionals: [p.taskId] }),
  },
  'task.tell': {
    label: 'Send guidance',
    lock: 'no-lock',
    capability: 'task.tell',
    confirm: false,
    consequence:
      'A running worker that can receive messages reads it at its next step; otherwise the next try’s brief includes it. ' +
      'It does not change what the task must achieve.',
    targets: (p) => task(p.taskId),
    refuse: (p, project, spellings) => guidanceText(p.text, project, spellings),
    invoke: (p) => ({ command: ['task', 'tell'], positionals: [p.taskId, p.text] }),
  },
  'task.tell.clear': {
    label: 'Withdraw guidance',
    lock: 'no-lock',
    capability: 'task.tell',
    confirm: false,
    consequence: 'Guidance that has not reached an agent yet is withdrawn.',
    targets: (p) => task(p.taskId),
    invoke: (p) => ({
      command: ['task', 'tell'],
      options: { clear: true },
      positionals: p.guidanceId ? [p.taskId, p.guidanceId] : [p.taskId],
    }),
  },
  'task.cancel': {
    label: 'Cancel this try',
    lock: 'no-lock',
    capability: 'task.cancel',
    confirm: true,
    consequence:
      'Kills the agent working on this try within seconds. The try is recorded as stopped by hand, not as a failure, ' +
      'and the task waits for its next try (or is held, if you choose). Other running work continues. ' +
      'If this try has already ended, nothing is stopped.',
    targets: (p) => task(p.taskId),
    invoke: (p) => ({
      command: ['task', 'cancel'],
      options: { attempt: p.attempt, hold: p.hold === true },
      positionals: [p.taskId, p.reason],
    }),
  },
  'plan.guidance': {
    label: 'Plan with this in mind',
    lock: 'lock',
    capability: 'plan.guidance',
    confirm: false,
    consequence:
      'Runs the planner now with your text as a hypothesis (not a requirement change). A frontier model call.',
    targets: () => [{ kind: 'planner', id: null }],
    refuse: (p, project, spellings) => guidanceText(p.text, project, spellings),
    invoke: (p) => ({ command: ['plan'], options: { guidance: p.text } }),
  },
  'manager.now': {
    label: 'Review now',
    lock: 'lock',
    capability: 'manager.now',
    confirm: false,
    consequence: 'Runs the manager’s review now, even if none is due. A frontier model call.',
    targets: () => [{ kind: 'manager', id: null }],
    refuse: (p, project, spellings) => guidanceText(p.note, project, spellings),
    invoke: (p) => ({ command: ['manager'], options: { now: true, note: p.note } }),
  },
  'goal.set': {
    label: 'Set goal',
    lock: 'lock',
    capability: 'goal.set',
    confirm: true,
    consequence:
      'Replaces the project’s goal and approves it. Every brief, plan and review from then on works toward the new goal; a try already running keeps the brief it started with. Whether the goal is met is checked again.',
    refuse: agentText((p) => ({ goal: p.text })),
    // One goal per project: `seen` holds GOAL.md's revision, so a goal changed after the user read it is refused.
    targets: () => [{ kind: 'goal', id: 'goal' }],
    invoke: (p, c) => ({ command: ['goal', 'set'], options: { file: c.file(p.text), approve: true } }),
  },
}

/**
 * A result with every trace of a configuration value replaced (D2.7, ruling 6): Ratchet's document
 * (`{ key, before, value }`) and any message or stderr line that quotes the value. Only a text value long enough
 * to be a secret is cut out of messages: a number, a switch or a short name cannot be one, and cutting `1` out
 * of "must be at least 1" would garble every digit 1 of the message (lane R review of Settings, item 8).
 */
export function redactValue(result: CommandResult, value: unknown): CommandResult {
  const literal = typeof value === 'string' && value.length >= SECRET_MIN_CHARS ? JSON.stringify(value) : undefined
  const scrub = (text: string) => (literal === undefined ? text : text.split(literal).join(REDACTED))
  const document = result.document
  return {
    ...result,
    message: result.message === null ? null : scrub(result.message),
    stderrTail: scrub(result.stderrTail),
    document:
      document !== null && typeof document === 'object' && 'key' in document
        ? { key: (document as { key: unknown }).key, before: REDACTED, value: REDACTED }
        : null,
  }
}

/** The shortest text value `redactValue` cuts out of Ratchet's messages. */
const SECRET_MIN_CHARS = 8

/** The catalogue entry of an action, typed loosely for the queue, which handles every action alike. */
export function actionDef(action: ActionName): ActionDef<ActionName> {
  return CATALOGUE[action] as unknown as ActionDef<ActionName>
}
