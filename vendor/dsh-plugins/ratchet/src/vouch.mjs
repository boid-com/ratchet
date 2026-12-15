/**
 * Who may vouch (NX-21, FLOW.md F24; the owner's decision of 24 November 2026).
 * These commands vouch for what no gate checked: `trust` seals an edit made outside ratchet, `integration adopt`
 * brings work onto the integration branch past the task gate, `task drop-check` drops a reviewer's check,
 * `flaky confirm` says a check is flaky, and a `config set` or `config preset` can turn a gate down. NX-24 adds,
 * at the owner's word of 25 November, approving the goal (`goal approve`, `goal set --approve`), changing a task's
 * acceptance statements (`task edit --accept`) and adopting a ruling (`ruling adopt`, `ruling add`, which adopts at
 * once). They are a person's: when an agent runs one it is refused, because a sealed record an agent may re-seal at
 * will seals nothing. R-APPROVAL-1 covers the same approval through `decide` (all flags, including a protected
 * test fix with --apply) and `decisions set`, with scoped rulings on or off. `task contract` and `ruling reject`
 * stay open to agents.
 *
 * The limit, plainly: ratchet knows an agent by what its environment says and by the actor it names. Without
 * separate operating-system users this stops an honest agent and an accident, not a hostile agent.
 */
import { isObject } from './records.mjs'
import { isDeepStrictEqual } from 'node:util'

/** The commands only a person may run, and what each vouches for. */
export const VOUCHING = Object.freeze({
  trust: 'accepts an edit made outside ratchet',
  'integration adopt': 'brings work onto the integration branch',
  'task drop-check': "drops a reviewer's check",
  'flaky confirm': 'says a check is flaky',
  'config set': 'turns a gate down',
  'config preset': 'turns a gate down',
  'test-migration reconcile': 'reconciles or disables test migration protection',
  // NX-24, the owner's answer of 25 Nov: what every task is judged against, and what steers the reviewers.
  'goal approve': 'approves the goal every task is judged against',
  'goal set --approve': 'approves the goal every task is judged against',
  'task edit --accept': "changes the statements a task's work is judged against",
  'ruling adopt': 'adopts a ruling, which steers the reviewers',
  'ruling add': 'adds a ruling, adopted at once, which steers the reviewers',
  decide: 'adopts an answer as a ruling and can approve a protected test fix',
  'decisions set': 'replaces the standing rulings, which steer the reviewers',
})

/**
 * Environment variables an agent's process carries, each with the agent it names, in the order they are
 * looked at: ratchet's own runs (a worker, a reviewer, a planner), then the shells of Claude Code, DSH and
 * Codex, then `AI_AGENT`, which agents of several makers set.
 */
export const AGENT_MARKERS = Object.freeze({
  RATCHET_ROLE: 'ratchet',
  CLAUDECODE: 'claude-code',
  DSH_SHELL: 'dsh',
  DSH_SESSION_ID: 'dsh',
  CODEX_TOOL_CALL_ID: 'codex',
  CODEX_SANDBOX: 'codex',
  CODEX_SANDBOX_NETWORK_DISABLED: 'codex',
  AI_AGENT: 'agent',
})

/** An actor (`--by`, `RATCHET_ACTOR`) that names an agent: `agent` or `agent:<name>`, or one of ratchet's roles. */
const AGENT_ACTOR = /^(agent(:.*)?|worker|planner|verifier|reviewer|auditor|manager|coach|steward)$/i

/** How a refusal names each kind of agent. */
export const AGENT_WORDS = Object.freeze({
  ratchet: "one of ratchet's own agent runs",
  'claude-code': 'Claude Code',
  dsh: 'a DSH agent',
  codex: 'Codex',
  agent: 'an agent',
  actor: 'an agent (the actor it names)',
})

/**
 * The agent that runs a command, or null for a person.
 * @param {Record<string, string | undefined>} env the command's environment
 * @param {string | null} by its actor
 * @param {{ cycle?: boolean }} [options] `cycle`: a queued request the cycle applies. Its environment is the
 *   cycle's, so only the request's actor counts; the requester's environment was looked at when it was queued.
 * @returns {'ratchet' | 'claude-code' | 'dsh' | 'codex' | 'agent' | 'actor' | null}
 */
export function agentCaller(env, by, { cycle = false } = {}) {
  if (typeof by === 'string' && AGENT_ACTOR.test(by)) return 'actor'
  if (cycle) return null
  for (const [name, agent] of Object.entries(AGENT_MARKERS)) {
    if (typeof env[name] === 'string' && env[name] !== '') return agent
  }
  return null
}

/** Every entry of a list or a map, as text, so that two can be compared. */
function entries(value) {
  if (Array.isArray(value)) return value.map((entry) => JSON.stringify(entry))
  if (value !== null && typeof value === 'object') return Object.entries(value).map((entry) => JSON.stringify(entry))
  return []
}

/** The entries of `from` that `to` does not have. */
function lost(from, to) {
  const kept = new Set(entries(to))
  return entries(from).filter((entry) => !kept.has(entry))
}

const shown = (from, to) => `${JSON.stringify(from)} to ${JSON.stringify(to)}`

/**
 * A gate that is a level: its values from the strictest to the loosest. Absent from a merged configuration is
 * the strictest (only `monitor.trespass` may be absent, and it then means true).
 */
const level = (...values) => ({ loosens: (from, to) => values.indexOf(to ?? values[0]) > values.indexOf(from ?? values[0]), words: (from, to) => shown(from ?? values[0], to ?? values[0]) })
/** Entries of a list or a map that each guard something: one removed or changed. */
const GUARDS = { loosens: (from, to) => lost(from, to).length > 0, words: (from, to) => `loses ${lost(from, to).join(', ')}` }
/** Entries that each let something through: one added (an exit code read as undetermined). */
const LETS_THROUGH = { loosens: (from, to) => lost(to, from).length > 0, words: (from, to) => `gains ${lost(to, from).join(', ')}` }
/** A command that decides acceptance: changed or emptied; one given where none was raises the gate. */
const DECIDES = { loosens: (from, to) => from !== '' && to !== from, words: shown }
/** Anything about how a result is reached or read (the shell, the environment, an adapter): any change. */
const ANY = { loosens: (from, to) => !isDeepStrictEqual(from, to), words: shown }
/** A number that loosens upward (a size cap, a count of findings let wait). */
const UP = { loosens: (from, to) => to > from, words: shown }
/** A number that loosens downward (a share reviewed, a protection required, a number of runs). */
const DOWN = { loosens: (from, to) => to < from, words: shown }
/** A limit where 0 is none: raised, or taken off. */
const LIMIT = { loosens: (from, to) => from !== 0 && (to === 0 || to > from), words: shown }
/** A reviewer, or a selection of what is run: set where none was (the whole suite, the verifier) or changed. */
const NARROWS = { loosens: (from, to) => to !== null && !isDeepStrictEqual(from, to), words: shown }
/** The verifier: changed once there is one (null to a runner turns review on). */
const REVIEWER = { loosens: (from, to) => from !== null && !isDeepStrictEqual(from, to), words: shown }
/** The runners: a change to one that reviews (the verifier, the routine reviewer, or a fallback of either). */
const RUNNERS = {
  loosens: (from, to, before) => reviewingRunners(before).some((name) => !isDeepStrictEqual(from?.[name], to?.[name])),
  words: (from, to, before) => `changes ${reviewingRunners(before).filter((name) => !isDeepStrictEqual(from?.[name], to?.[name])).map((name) => JSON.stringify(name)).join(', ')}, which reviews`,
}
/** Anyone's: a time limit, a runner that does not review, the planner's targets, notices, retention, the journal. */
const ANYONES = null

/** The runners that review in a configuration: the verifier, the routine reviewer, and their fallbacks. */
function reviewingRunners(config) {
  const reviewers = [config.roles?.verifier, config.verification?.routine?.runner].filter((name) => typeof name === 'string')
  return [...new Set(reviewers.flatMap((name) => [name, ...(config.runners?.[name]?.fallback ?? [])]))]
}

/**
 * Every key of the configuration, by what a change to it means (FLOW.md F24). A key that is not here is a gate: a
 * change to it is a person's (`unclassified` in `gatesDown`). A rule covers one key; only a map of names the project
 * chooses (`env`, `checks`, `runners`, `jobs`, `mission.requirements`, `testFixes.controls`, `progress.areas`) takes
 * one rule for all its entries. `vouch.test.mjs` walks the merged defaults and fails on a key with no rule, or a
 * rule on a section, so a new key is classified when it is added.
 */
export const CONFIG_RULES = Object.freeze({
  version: ANYONES,
  'authorization.mode': level('human', 'project'),
  mainBranch: ANY,
  integrationBranch: ANY,
  worktreeRoot: ANYONES,
  shell: ANY,
  env: ANY,
  'project.protected': GUARDS,
  'project.setup.cmd': DECIDES,
  'project.setup.timeoutSec': ANYONES,
  'project.contractPreflight.cmd': DECIDES,
  'project.contractPreflight.timeoutSec': ANYONES,
  'project.regression.cmd': DECIDES,
  'project.regression.timeoutSec': ANYONES,
  'project.regression.format': ANY,
  'project.regression.passCountRegex': ANY,
  'project.regression.recheckBaseline': level(true, false),
  'project.regression.migration': { loosens: (from, to) => from == null ? (to?.retiredFiles?.length ?? 0) > 0 || (to?.approvedMigrations?.length ?? 0) > 0 : !isDeepStrictEqual(from, to), words: shown },
  'project.regression.schedule': level('every-attempt', 'batched'),
  'project.regression.batch.minutes': LIMIT,
  'project.regression.batch.accepted': LIMIT,
  'project.regression.select': NARROWS,
  'project.regression.jobs': ANYONES,
  'project.regression.onForeign': ANYONES,
  'project.budgets': GUARDS,
  checks: ANY,
  // Watches can steer evidence refreshes, so their scope and instructions are operator-controlled.
  'evidence.watches': ANY,
  'execution.key': ANYONES,
  'execution.leaseRoot': ANYONES,
  'execution.slots': ANYONES,
  'execution.memoryBudgetMiB': ANYONES,
  'execution.backend': ANYONES,
  'execution.memoryMiB': ANYONES,
  'execution.maxProcesses': ANYONES,
  'execution.cpuPercent': ANYONES,
  'execution.leaseSeconds': ANYONES,
  'mission.enforce': level(true, false),
  'mission.requirements': GUARDS,
  'mission.minimumHours': DOWN,
  'goal.doneCmd': DECIDES,
  'goal.timeoutSec': ANYONES,
  'goal.onEdit': ANYONES,
  'roles.worker': ANYONES,
  'roles.planner': ANYONES,
  'roles.verifier': REVIEWER,
  'roles.auditor': ANYONES,
  'roles.coach': ANYONES,
  'roles.manager': ANYONES,
  'manager.intervalMinutes': ANYONES,
  'manager.timeoutSec': ANYONES,
  'manager.maxActions': ANYONES,
  'manager.maxRecoveriesPerTask': ANYONES,
  'manager.readyTarget': ANYONES,
  // RR-7: how soon a technical question brings a review; the answers it may give are fixed by the code.
  'manager.incidentMinutes': ANYONES,
  'coach.timeoutSec': ANYONES,
  'coach.maxPerTask': ANYONES,
  runners: RUNNERS,
  'attempts.perTier': ANYONES,
  'attempts.retryFrom': ANYONES,
  'attempts.maxRebaseRetries': ANYONES,
  'attempts.blockedEscalatesTierFirst': ANYONES,
  'attempts.reuseReadmission': ANYONES,
  'limits.attemptSeconds': ANYONES,
  'limits.maxChangedLines': UP,
  'limits.maxChangedFiles': UP,
  'limits.maxFileBytes': UP,
  'limits.maxChangedBytes': UP,
  'limits.maxOutputBytes': ANYONES,
  'limits.forbiddenPaths': GUARDS,
  'limits.outputTailChars': ANYONES,
  'limits.onTamper': ANYONES,
  'limits.onStrayFiles': ANYONES,
  'limits.onOutOfScope': ANYONES,
  'limits.workerDeniedCommands': GUARDS,
  'limits.operatorFilesReadOnly': level(true, false),
  'limits.onOperatorEdit': ANYONES,
  'limits.onOutsideEdit': ANYONES,
  'limits.onCrashLoop': ANYONES,
  'limits.pauseNoticeMinutes': ANYONES,
  'limits.roleRetries': ANYONES,
  'monitor.trespass': level(true, false),
  'monitor.failureFamilyKillAt': ANYONES,
  'monitor.jobAwareStall': ANYONES,
  'monitor.identicalCallKillAt': ANYONES,
  'monitor.identicalErrorKillAt': ANYONES,
  'monitor.stallSeconds': ANYONES,
  'monitor.silenceSeconds': ANYONES,
  'monitor.pollSeconds': ANYONES,
  'monitor.killGraceSeconds': ANYONES,
  'tick.maxSeconds': ANYONES,
  'tick.maxAttempts': ANYONES,
  'parallel.max': ANYONES,
  'parallel.pipeline': ANYONES,
  'parallel.inFlight': ANYONES,
  'parallel.serializePaths': ANYONES,
  // RR-10: a file listed here merges where it would conflict; what is merged is gated again but not reviewed again,
  // so a path added is a person's (a path removed raises the gate).
  'parallel.appendOnlyPaths': LETS_THROUGH,
  'project.regression.retired': LETS_THROUGH,
  'verification.mode': level('required', 'advisory', 'off'),
  'verification.maxRounds': DOWN,
  'verification.onUnreproduced': level('block', 'flag'),
  'verification.timeoutSec': ANYONES,
  'verification.canary.required': level(true, false),
  'verification.canary.maxAgeHours': UP,
  'verification.routine.runner': NARROWS,
  'verification.routine.maxLines': UP,
  'verification.sample': DOWN,
  'verification.lateFindings': level('block', 'defer'),
  'verification.deferFromRound': DOWN,
  'verification.maxDeferred': UP,
  'verification.observations': level('block-on-high', 'advise', 'off'),
  'verification.ambiguities': level('ask', 'keep'),
  'audit.everyTicks': ANYONES,
  'audit.everyAccepted': ANYONES,
  'audit.timeoutSec': ANYONES,
  'audit.onCritical': ANYONES,
  'plan.readyTarget': ANYONES,
  'plan.maxPending': ANYONES,
  'plan.auto': ANYONES,
  'plan.autoWhenEmpty': ANYONES,
  'plan.maxTasks': ANYONES,
  'plan.approval': level('human', 'contract-gate'),
  'plan.timeoutSec': ANYONES,
  'plan.limits.maxScopeGlobs': LIMIT,
  'plan.limits.maxGoalChars': LIMIT,
  'plan.limits.maxAcceptance': LIMIT,
  'plan.maxRefusedPlans': ANYONES,
  'brief.goalMaxChars': ANYONES,
  'brief.decisionsMaxChars': ANYONES,
  'brief.layout': ANYONES,
  'brief.priorAttempts': ANYONES,
  'humanQueue.maxAwaitingReview': ANYONES,
  'humanQueue.maxOpenEscalations': ANYONES,
  'humanQueue.onFull': ANYONES,
  'progress.noProgressFailedAttempts': ANYONES,
  'progress.noProgressDistinctTasks': ANYONES,
  'progress.onNoProgress': ANYONES,
  'progress.areas': ANYONES,
  'sizing.importCheck': level(true, false),
  'sizing.splitAfter': ANYONES,
  'sizing.review': level('first-dispatch', 'off'),
  'sizing.sample': ANYONES,
  'sizing.suspectAfter': ANYONES,
  'sizing.budget.toolCalls': ANYONES,
  'sizing.budget.outputTokens': ANYONES,
  'testFixes.approval': level('human', 'reviewer'),
  'testFixes.controls': GUARDS,
  'budget.frontier.reserveCalls': ANYONES,
  'budget.frontier.reserveUsd': ANYONES,
  'budget.frontier.maxCallsPerDay': ANYONES,
  'budget.frontier.maxUsdPerDay': ANYONES,
  'budget.frontier.assumeUsdPerCall': ANYONES,
  'budget.frontier.assumeUsdPerMinute': ANYONES,
  'plugin.maxContinuations': ANYONES,
  'plugin.scopeGuard': level(true, false),
  'plugin.afterPassCalls': ANYONES,
  'plugin.nudges': ANYONES,
  'notify.cmd': ANYONES,
  'notify.haltRepeatMinutes': ANYONES,
  'notify.stallMinutes': ANYONES,
  'journal.maxBytes': ANYONES,
  'journal.keep': ANYONES,
  'checkpoint.maxChars': ANYONES,
  'retention.evidenceDays': ANYONES,
  'retention.keepFailedWorktrees': ANYONES,
  'exit.undeterminedCodes': LETS_THROUGH,
  'lint.tasks': level('reject', 'warn', 'off'),
  'health.include': ANYONES,
  'health.exclude': ANYONES,
  'health.maxFileLines': ANYONES,
  'health.clone.mode': ANYONES,
  'health.clone.minLines': ANYONES,
  'health.clone.minTokens': ANYONES,
  'stewardship.enabled': ANYONES,
  'stewardship.maxPending': ANYONES,
  'stewardship.maxShare': ANYONES,
  'stewardship.shareWindow': ANYONES,
  'stewardship.refactor.enabled': ANYONES,
  'stewardship.refactor.minProtection': DOWN,
  'stewardship.tests.enabled': ANYONES,
  'stewardship.tests.approval': level('human', 'reviewer'),
  'stewardship.tests.repeat': DOWN,
  'stewardship.tests.map': GUARDS,
  'stewardship.mutation.sample': DOWN,
  'stewardship.mutation.maxSeconds': ANYONES,
  'stewardship.mutation.maxSuiteSeconds': ANYONES,
  'stewardship.mutation.seed': ANYONES,
  'commands.inbox': ANYONES,
  'rulings.scoped': ANYONES,
  'requirementAudit.everyAccepted': ANYONES,
  'requirementAudit.everyTicks': ANYONES,
  'requirementAudit.rerun': ANYONES,
  'requirementAudit.auditor': ANYONES,
  'requirementAudit.maxProposals': ANYONES,
  'reportGaps.brief': ANYONES,
  'reportGaps.reviewer': level(false, true),
  'areas.enforce': level('on', 'warn', 'off'),
  'flaky.mode': level('off', 'record'),
  'flaky.judge': level('first', 'rerun'),
  'flaky.taskAt': ANYONES,
  'flaky.repeat': ANYONES,
  'flaky.outputChars': ANYONES,
  'flaky.keep': ANYONES,
  'budgets.overRuns': UP,
  'goalClaims.mode': level('check', 'off'),
  'goalClaims.handbacks': ANYONES,
  'agentCommands.contain': level('on', 'off'),
  'agentCommands.commandTimeoutSec': ANYONES,
  'agentCommands.afterFinalSec': ANYONES,
  'requirementLinks.mode': level('ask', 'off'),
  'tests.catalogue': ANYONES,
  'tests.kinds': ANYONES,
  'tests.cost.fastSec': ANYONES,
  'tests.cost.slowSec': ANYONES,
  'tests.stability.window': ANYONES,
  'tests.results.record': ANYONES,
  'tests.results.keepDays': ANYONES,
  'tests.results.forgetAfterRuns': ANYONES,
  'tests.brief.block': ANYONES,
  'tests.brief.maxChars': ANYONES,
  'tests.brief.maxTests': ANYONES,
  'tests.brief.budgetSec': ANYONES,
  'tests.fullSuiteCheck': level('refuse', 'warn', 'allow'),
  jobs: ANYONES,
})

/**
 * The gates a configuration change turns down: every key whose rule says the change loosens it, and every
 * changed key no rule covers (fail closed).
 * @param {object} before the merged configuration (`validateConfig`) before the change
 * @param {object} after the merged configuration after it
 * @returns {{ key: string, change: string }[]} each key, and the change in words
 */
export function gatesDown(before, after) {
  const down = []
  const walk = (from, to, path) => {
    if (Object.hasOwn(CONFIG_RULES, path)) {
      const rule = CONFIG_RULES[path]
      if (rule !== ANYONES && rule.loosens(from, to, before)) down.push({ key: path, change: rule.words(from, to, before) })
      return
    }
    if (isObject(from) || isObject(to)) {
      for (const key of new Set([...Object.keys(from ?? {}), ...Object.keys(to ?? {})])) walk(from?.[key], to?.[key], path === '' ? key : `${path}.${key}`)
      return
    }
    if (!isDeepStrictEqual(from, to)) down.push({ key: path, change: 'changed, and is not classified (FLOW.md F24)' })
  }
  walk(before, after, '')
  return down
}
