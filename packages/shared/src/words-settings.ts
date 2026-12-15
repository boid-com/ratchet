/** Configuration help, capabilities and setup choices. */

import type { ConfigKey } from './entities/commands.ts'
import type { ReadonlyLimit, ReleaseMismatch, SettingGroup } from './entities/settings.ts'
import type { DoctorCheck, RegressionFormat, RunnerChoice, SetupStep } from './entities/setup.ts'
import type { DirectiveKind, VersionSource } from './entities/steer.ts'

// ---------------------------------------------------------------------------------------------------------
// What people did, as the journal records it (`human.action` and the like; REV-9 "since you last looked").
// Added by lane F. An unlisted code is shown as it is.
export const OPERATOR_ACTION_WORDS: Readonly<Record<string, string>> = {
  decide: 'answered a question',
  pause: 'paused the run',
  resume: 'resumed the run',
  halt: 'stopped the run',
  unhalt: 'started the run again',
  'review.ack': 'looked at finished work',
  'task.add': 'added a task',
  'task.reject': 'withdrew a task',
  'task.retry': 'retried a task',
  'task.replace': 'replaced a task with finished work',
  'task.drop-check': 'dropped a reviewer check',
  'task.edit': 'edited a task',
  'task.priority': 'changed what goes first',
  'task.tell': 'sent guidance to a task',
  'task.release': 'released a held task',
  config: 'changed a setting',
  note: 'wrote a note',
  decisions: 'changed the standing decisions',
  lessons: 'changed the lessons for workers',
  sync: 'brought in the main branch',
  canary: 'checked the reviewer',
  init: 'set the project up',
  'goal.set': 'wrote the goal',
  'goal.approve': 'approved the goal',
  'task.approve': 'approved proposed tasks',
  'task.hold': 'held a task back',
  'task.import': 'imported tasks',
  'task.tell.clear': 'withdrew guidance to a task',
  'task.cancel': 'stopped the agent working on a task',
  'dsh.setup': 'set up the worker program',
  plan: 'asked the planner for tasks',
  manager: 'asked the manager for a review',
  trust: "accepted Ratchet's records as they are on disk",
  gc: 'cleaned up old work folders',
  // Ratchet's core packages (FLOW.md FL-1 to FL-16).
  'area.set': 'set the areas the project is divided into',
  'audit.requirements': 'checked the work against the requirements',
  'feedback.add': 'left a remark',
  'feedback.dispose': 'decided what to do with a remark',
  'flaky.confirm': 'confirmed that a check fails now and then',
  'flaky.close': 'closed the record of a check that failed now and then',
  'link.add': 'linked a task to a requirement',
  'link.drop': 'removed the link between a task and a requirement',
  'ruling.add': 'made a ruling',
  'task.contract': 'gave a task its test files',
  'integration.adopt': 'brought work that was taken out back onto the finished work',
  restore: 'put Ratchet’s records and its finished work back as Ratchet had them',
  'integration.discard': 'recorded that work no task made is not wanted',
}

/** The New project wizard's steps (PRJ-4): a title, what the step does, and its button. */
export const SETUP_STEP_WORDS: Readonly<Record<SetupStep, { title: string; does: string; button: string }>> = {
  repository: {
    title: 'Create the repository',
    does: 'Makes this folder a git repository with a first, empty commit on the branch "main".',
    button: 'Create the repository',
  },
  init: {
    title: 'Make it a Ratchet project',
    does: 'Ratchet adds its own folder, .ratchet, which git ignores, and a branch where finished work collects. Your files are not changed.',
    button: 'Set up Ratchet here',
  },
  goal: {
    title: 'Say what to build',
    does: "The goal goes whole into every agent's instructions. Write it and approve it now, or start discovery from a client's brief.",
    button: 'Save and approve the goal',
  },
  configure: {
    title: 'Choose the tests and the agents',
    does: 'How the project is tested, what no agent may change, and which agents write and review the code. Settings can change all of it later.',
    button: 'Save these choices',
  },
  doctor: {
    title: 'Check the project',
    does: "Ratchet's health check: git, the settings, the agents' programs, and the whole test suite run once on the main branch.",
    button: 'Run the health check',
  },
  schedule: {
    title: 'Start the schedule',
    does: 'Installs a timer on this machine that lets Ratchet take its next step every so often. You can also start it later from Settings.',
    button: 'Install the schedule',
  },
}

/** The agents a new project can start with. */
export const RUNNER_CHOICE_WORDS: Readonly<Record<RunnerChoice, { label: string; description: string }>> = {
  'claude-sonnet': { label: 'Claude Sonnet', description: 'Careful and capable; costs more per task.' },
  'claude-haiku': { label: 'Claude Haiku', description: 'Fast and inexpensive; good for small, well-described tasks.' },
  codex: { label: 'Codex', description: "OpenAI's coding agent, through its own command line." },
}

/** How Ratchet reads the test suite's result. */
export const TEST_FORMAT_WORDS: Readonly<Record<RegressionFormat, { label: string; description: string }>> = {
  exit: {
    label: 'Passed or failed',
    description:
      'Ratchet reads only whether the command succeeded. It cannot notice tests that were deleted or skipped.',
  },
  tap: {
    label: 'Each test (TAP output)',
    description: 'The command prints TAP, and Ratchet reads the result of every test.',
  },
}

/** Ratchet's health checks by id (`doctor.mjs`); a check not listed shows its id. */
export const DOCTOR_CHECK_WORDS: Readonly<Record<string, string>> = {
  git: 'Git',
  config: 'Settings file',
  'work-root': "Ratchet's work folder",
  integrity: "Ratchet's records unchanged",
  state: 'Run state',
  sentinels: 'Not paused or stopped',
  goal: 'Approved goal',
  branches: 'Branches',
  'integration-checkout': 'Finished-work branch free',
  roles: 'Agents for each role',
  protected: 'Paths no agent may change',
  regression: 'Test suite command',
  verification: 'Independent review',
  budget: 'Spending reported',
  decisions: 'Standing decisions',
  dsh: 'DSH',
  setup: 'Preparation command on main',
  'regression-run': 'Test suite on main',
  mission: 'Requirements',
  execution: 'Process limits',
  // NX-23: settings outside the defaults and the unattended preset, named with their reason.
  experimental: 'Experimental settings',
  'stewardship-tests': 'Tests for each source file (upkeep)',
}

/** The words for a health check's id: known ids in words, `runner worker` as "Agent program: worker". */
export function doctorCheckWords(id: DoctorCheck['id']): string {
  const known = DOCTOR_CHECK_WORDS[id]
  if (known !== undefined) return known
  const runner = /^runner (.+)$/.exec(id)
  if (runner) return `Agent program: ${runner[1]}`
  const confinement = /^confinement (.+)$/.exec(id)
  if (confinement) return `What agent ${confinement[1]} can reach`
  return id
}

/** How a version of the standing decisions or the lessons came about (lane G, DIR-2). */
export const VERSION_SOURCE_WORDS: Readonly<Record<VersionSource, string>> = {
  set: 'saved',
  add: 'lesson added',
  answer: 'ruling added by an answer',
  trust: 'edited by hand and vouched for',
  'first-seen': 'first seen by this interface',
  unknown: 'changed (Ratchet’s records do not say how)',
}

/** The two directives' names (lane G, DIR-1). */
export const DIRECTIVE_WORDS: Readonly<Record<DirectiveKind, string>> = {
  decisions: 'Standing decisions',
  lessons: 'Lessons for workers',
}

/** The settings this interface may change, in words (lane G, SET-1). The key shows beside it, dim. */
export const CONFIG_KEY_WORDS: Readonly<Record<ConfigKey, string>> = {
  'limits.attemptSeconds': 'Time limit of one try',
  'tick.maxSeconds': 'Time limit of one cycle',
  'tick.maxAttempts': 'Tries started per cycle, at most',
  'manager.intervalMinutes': 'Manager review every',
  'parallel.max': 'Workers at the same time',
  'parallel.inFlight': 'Tries in progress at once (working, checked or reviewed), at most',
  'plan.auto': 'Plan new tasks automatically',
  'plan.readyTarget': 'Keep this many tasks ready',
  'plan.maxPending': 'Unfinished tasks before the planner stops adding, at most',
  'budget.frontier.maxCallsPerDay': 'Cloud model calls per day',
  'budget.frontier.maxUsdPerDay': 'Cloud model spend per day',
  'roles.worker': 'Worker runners',
  'roles.planner': 'Planner runner',
  'roles.manager': 'Manager runner',
  'roles.coach': 'Coach runner',
  'roles.auditor': 'Auditor runner',
  'plan.maxRefusedPlans': 'Refused plans in a row before you are asked',
  'goalClaims.mode': 'When the planner says the goal is met',
  'requirementLinks.mode': 'Tasks name the requirements they serve',
  'limits.onOutsideEdit': 'When Ratchet’s records or its branch are changed by hand',
  'limits.onCrashLoop': 'When the supervisor keeps dying while one task runs',
  'project.regression.onForeign': 'When the full suite fails because of work no task made',
  'agentCommands.contain': 'Agents’ commands that wait for input',
  'notify.haltRepeatMinutes': 'While the run is stopped, say so again every',
  'notify.stallMinutes': 'Say that nothing moves after',
}

/**
 * What an option does, in plain words, under its name (RS-3: the options of FL-12 to FL-17). Every word of a
 * choice is in `SETTING_CHOICE_WORDS`.
 */
export const SETTING_WHAT_WORDS: Readonly<Partial<Record<ConfigKey, string>>> = {
  'plan.maxRefusedPlans':
    'When Ratchet refuses every task a plan proposes, the planner plans again. After this many refused plans in a row, automatic planning waits and you are asked what to do.',
  'goalClaims.mode': 'A plan with no task, while nothing else can move, is the planner saying the goal is met.',
  'requirementLinks.mode':
    'Whether the planner names, for each task, the requirements it serves and the statements its check proves.',
  'limits.onOutsideEdit':
    'Ratchet keeps a protected copy of its records. A change made outside Ratchet to its state, its task records or the branch with the finished work is caught at the next cycle.',
  'limits.onCrashLoop':
    'When the supervisor dies three cycles in a row and the same task was running each time, that task is the likely cause.',
  'project.regression.onForeign':
    'A commit on the branch with the finished work that no task made (a commit by hand, another tool) can break the full suite.',
  'agentCommands.contain':
    'A command that waits for input an agent never gives can keep a try waiting for its whole time limit.',
  'notify.haltRepeatMinutes':
    'A stop is said when it begins. While the run is stopped or paused, the cycles in between write nothing; this often one says it again, and for a stop the notification runs again. 0: every cycle says it.',
  'notify.stallMinutes':
    'When no try starts, ends or is added to the finished work for this long while tasks are ready, Ratchet says the run stalls (and the notification runs). 0: never.',
}

/** A choice of a `choice` option (RS-3): its short name, and what the run then does. */
export interface ChoiceWords {
  readonly label: string
  readonly means: string
}

/** The words of each choice of a `choice` option (RS-3), checked against the vendored Ratchet. */
export const SETTING_CHOICE_WORDS: Readonly<Partial<Record<ConfigKey, Readonly<Record<string, ChoiceWords>>>>> = {
  'goalClaims.mode': {
    off: { label: 'Off', means: 'A plan with no task counts as a failed plan, as before.' },
    check: {
      label: 'Check',
      means:
        'The requirement audit checks the claim: requirements not yet working go back to the planner; when none is left, you are asked whether the goal is met.',
    },
  },
  'requirementLinks.mode': {
    off: { label: 'Off', means: 'Not asked.' },
    ask: { label: 'Ask', means: 'Each task names its requirements, and accepted work can be linked to them later.' },
  },
  'limits.onOutsideEdit': {
    halt: {
      label: 'Stop',
      means:
        'The run stops until a person deals with the change (the Now page says which): a record or the branch changed by hand is put back (“ratchet restore”, once the run’s Ratchet has it), and work on a moved branch is brought back through the checks; if an edit to a record is right, “ratchet trust” accepts it as it is, with everything it records; then “ratchet unhalt”.',
    },
    restore: {
      label: 'Restore',
      means:
        'The protected records and the branch are put back, the changed file is kept aside, and the run goes on; a change that keeps coming back still stops it.',
    },
  },
  'limits.onCrashLoop': {
    halt: { label: 'Stop', means: 'The run stops until a person has found and fixed the cause.' },
    'hold-task': {
      label: 'Only that task waits',
      means: 'That task is held and asks you what kills the supervisor; the rest of the run goes on.',
    },
  },
  'project.regression.onForeign': {
    hold: {
      label: 'Wait',
      means: 'No try starts until the suite passes again, and you are asked about that work.',
    },
    'set-aside': {
      label: 'Set aside',
      means:
        'That work is taken out onto a branch of its own when the suite passes without it, you are asked whether it belongs, and the run goes on (“ratchet integration adopt” takes it back).',
    },
  },
  'agentCommands.contain': {
    off: { label: 'Off', means: 'Not limited, as before.' },
    on: {
      label: 'On',
      means:
        'Agents are told their commands get no input; a Claude agent’s commands each get a time limit, and a reviewer that said it is done is stopped soon after.',
    },
  },
}

/**
 * Whether a notification is set (RS-3, S10). Its text is never shown: it may hold a secret. Without one,
 * `NOBODY_TOLD_WORDS`.
 */
export const NOTIFY_SET_WORDS =
  'A notification command is set; its text is not shown here, as it may contain a secret. Ratchet runs it when the run is held, when it asks you a question (every stop asks one), while a stop lasts, when nothing moves, and after a run of the full suite.'

/** What a notification that went out was about (journal `notify { event }`; RS-3, S10). */
export const NOTIFY_EVENT_WORDS: Readonly<Record<string, string>> = {
  'escalation.open': 'a question for you',
  hold: 'the run is held',
  notice: 'a notice',
  'halt.reminder': 'the run is still stopped',
  'run.stalled': 'nothing moves',
  'batch.result': 'a run of the full suite ended',
  'operator-edit': 'a file of yours was edited outside Ratchet',
  'sentinel.unexplained': 'a stop or a pause no command made',
}

/** An option the Ratchet that runs this project lacks (RS-3): Ratchet refuses a configuration with a key it does not know. */
export const SETTING_MISSING_WORDS =
  'The Ratchet that runs this project does not have this option; setting it would make that Ratchet refuse the whole configuration.'

/** Limits the Settings page shows but does not change (lane G, F27). */
export const READONLY_LIMIT_WORDS: Readonly<Record<ReadonlyLimit, string>> = {
  'verification.timeoutSec': 'Time limit of one review',
  'project.regression.timeoutSec': 'Time limit of the full test suite',
  'monitor.stallSeconds': 'A worker whose files stop changing is stopped after',
  'monitor.silenceSeconds': 'An agent that prints nothing is stopped after',
}

/** The sections of the Settings page (lane G, SET-1). */
export const SETTING_GROUP_WORDS: Readonly<Record<SettingGroup, string>> = {
  time: 'Time limits',
  parallel: 'Parallel work',
  planning: 'Planning',
  budget: 'Cloud model budget',
  roles: 'Who does each job',
  trouble: 'When something goes wrong',
  telling: 'Who is told',
}

/**
 * Ruling 41 (3): an action the project's Ratchet lacks is not offered; in its place the page says why, and what would
 * make it available. The project's Ratchet is the release that runs its cycles, so no other one is ever used instead.
 */
export function missingCapabilityWords(label: string): string {
  return `${label}: this project’s Ratchet cannot do this. Updating the project’s Ratchet release makes it available.`
}

/** Releases that differ from the schedule's (lane G, SET-3). */
export const RELEASE_MISMATCH_WORDS: Readonly<Record<ReleaseMismatch, string>> = {
  registered:
    'The Ratchet registered for this project differs from the one its schedule runs. The schedule’s Ratchet runs every command here too, so this page and its buttons use one release, and the registered one is not used. Register the schedule’s release, or none, to clear this.',
  'worker-plugin':
    'Workers load Ratchet’s plugin from a different release than the schedule runs, so the checks inside a try may lag behind the supervisor.',
}
