/** Distinguish integrity halts, repeated crashes and operator stops. */
import type { Question, RecordRef, RemedyStep, Standing, StandingCause } from '@ratchet-ui/shared'
import type { HaltFacts, JournalFacts } from './journal-facts.ts'
import { capable, event, NOT_SAID, openQuestion, type StandingInput, step } from './standing-common.ts'

/** A path an integrity violation names, as the record it is: a git ref, or a file of the state directory. */
function pathRef(path: string, reason: string | null): RecordRef {
  return { kind: path.startsWith('refs/') ? 'ref' : 'file', id: path, label: reason, at: null }
}

/** Why a halt stands, from its reason (Ratchet's own halts name themselves; anything else is a person's). */
function haltCause(reason: string, halt: HaltFacts | null): StandingCause {
  if (reason.startsWith('integrity:')) return 'outside-edit'
  if (reason === 'crash-loop') return halt?.afterErrors === true ? 'internal-error' : 'crash-loop'
  return reason.trim() === '' ? 'halt' : 'person'
}

const UNHALT = step('unhalt', ['ratchet', 'unhalt'])

/** FLOW.md F19: `ratchet restore` puts back what was changed outside Ratchet, the integration branch included. */
const RESTORE_COMMAND = 'records.restore-command'

/**
 * What ends a stop for something changed outside Ratchet, in order: the same three ways out as ratchet-view's guard
 * (`remedies.js` wayOut), so that the site and the operator's conversation never disagree.
 * - **restore**: the release has `ratchet restore` (FL-19). It puts back the sealed files and a moved branch alike,
 *   keeping the hand commits on `ratchet/foreign/<stamp>`; then `unhalt`; then the kept commits through the checks.
 * - **trust**: no restore, and a sealed file is changed. Until it is put back or accepted every command that takes
 *   the lock refuses, `unhalt` included, and no command puts it back: look at it, then `trust` accepts it as it is,
 *   unchecked (for `state.json` whatever it records, a moved branch included, as on 20 November); then `unhalt`.
 * - **by hand**: no restore, and only a branch was moved. Ratchet has no command that puts it back; steps for a
 *   terminal: keep the hand commits on a branch of their own, put the branch back where Ratchet sealed it, `unhalt`,
 *   then bring the commits in where the release can (`integration adopt` refuses while the halt stands).
 * A step the release does not have is never named (the live run's da327fb has no adopt and no `task contract`).
 */
function outsideEditRemedy(
  records: readonly RecordRef[],
  violation: HaltFacts['violation'],
  question: Question | null,
  since: string | null,
  input: StandingInput,
): RemedyStep[] {
  const has = capable(input)
  const files = records.filter((record) => record.kind === 'file').map((record) => record.id)
  const moves = records
    .filter((record) => record.kind === 'ref')
    .map((record) => {
      const seen = violation?.violations.find((entry) => entry.path === record.id)
      return { ref: record.id, actual: seen?.actual ?? null, expected: seen?.expected ?? null }
    })
  const contract = /--contract-ref ([0-9a-f]{7,64})/.exec(question?.recommendation ?? '')?.[1]
  const bringIn = (commit: string | null): RemedyStep[] =>
    contract !== undefined && has('task.contract')
      ? [step('task-contract', ['ratchet', 'task', 'contract', '<task>', '--contract-ref', contract], [contract])]
      : commit !== null && has('integration.adopt')
        ? [step('integration-adopt', ['ratchet', 'integration', 'adopt', commit], [commit])]
        : []
  if (has(RESTORE_COMMAND)) {
    const restore = step('restore', ['ratchet', 'restore'], [...files, ...moves.map((move) => move.ref)])
    return [{ ...restore, note: 'restore-may-leave' }, UNHALT, ...moves.flatMap((move) => bringIn(move.actual))]
  }
  const git = (...args: string[]) => ['git', '-C', input.repo, ...args]
  const byHand = (move: (typeof moves)[number]): RemedyStep[] => {
    if (move.expected === null) return []
    const branch = move.ref.replace(/^refs\/heads\//, '')
    // A stamp from the halt, not from now: the standing reads the same at every look.
    const keep = `outside/moved-${(since ?? 'unknown').slice(0, 19).replace(/[:T]/g, '-')}`
    return [
      // The moved branch's tip, kept as it is: exactly what the update-ref below replaces (lane D's guard names it so).
      ...(move.actual === null ? [] : [step('keep-commits', git('branch', keep, branch), [branch])]),
      step('restore-branch', git('update-ref', move.ref, move.expected), [branch]),
    ]
  }
  if (files.length > 0) {
    const dir = input.stateDir
    const look = files.map((file) =>
      step(
        'look-file',
        file === 'state.json' && has('integration.accepted')
          ? ['diff', `${dir}/sealed/state.json`, `${dir}/state.json`]
          : ['cat', `${dir}/${file}`],
        [file],
      ),
    )
    const trust = step('trust-unchecked', ['ratchet', 'trust'], files)
    // A state.json changed by hand may record the moved tip: then the branch cannot be put back by hand first.
    const branchSteps = files.includes('state.json') ? [] : moves
    return [
      ...look,
      files.includes('state.json') ? { ...trust, note: 'trust-takes-state' } : trust,
      ...branchSteps.flatMap(byHand),
      UNHALT,
      ...branchSteps.flatMap((move) => bringIn(move.actual)),
    ]
  }
  return [...moves.flatMap(byHand), UNHALT, ...moves.flatMap((move) => bringIn(move.actual))]
}

/** S1: a halt that lasts. Nothing runs until a person runs `ratchet unhalt`. */
export function halted(input: StandingInput): Standing | null {
  const { supervisor, facts, questions } = input
  if (supervisor.halted === null) return null
  const halt = facts.halt
  const reason = supervisor.halted.reason
  const code = haltCause(reason, halt)
  const question = openQuestion(questions, code === 'outside-edit' ? ['integrity'] : ['crash-loop'])
  const records: RecordRef[] = []
  if (halt !== null) records.push(event(halt.seq, 'halt', halt.at))
  const violation = halt?.violation ?? null
  if (violation !== null) {
    records.push(event(violation.seq, 'integrity.violation', violation.at))
    for (const path of violation.paths) {
      records.push(pathRef(path, violation.violations.find((entry) => entry.path === path)?.reason ?? null))
    }
  } else if (code === 'outside-edit') {
    for (const path of reason
      .slice('integrity:'.length)
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean)) {
      records.push(pathRef(path, null))
    }
  }
  if (question !== null)
    records.push({ kind: 'question', id: question.id, label: question.kind, at: question.createdAt })
  const remedy =
    code === 'outside-edit'
      ? outsideEditRemedy(records, violation, question, supervisor.halted.at ?? halt?.at ?? null, input)
      : code === 'crash-loop'
        ? [step('find-crash', null), UNHALT]
        : code === 'internal-error'
          ? [step('repair', null), UNHALT]
          : [UNHALT]
  return {
    kind: 'halted',
    since: supervisor.halted.at ?? halt?.at ?? null,
    cause: { code, detail: reason, records },
    remedy,
    actor: { who: 'person', at: null },
    said:
      halt === null
        ? NOT_SAID
        : { times: halt.reported.times, lastAt: halt.reported.lastAt, skippedCycles: halt.skipped },
  }
}

/** The questions a halt opens (`haltSupervisor`): their cause is the halt. */
const HALT_QUESTION_KINDS: readonly string[] = ['integrity', 'crash-loop']

/**
 * Ruling 39: a question opened by a halt that has ended since (an `unhalt` after it was asked, and no halt stands)
 * is past while it stays open: releases before FL-19 leave it open at `unhalt`.
 */
export function withCauseEnded(question: Question, facts: JournalFacts, halted: boolean): Question {
  const unhalt = facts.lastUnhalt
  const ended =
    !halted &&
    question.status === 'open' &&
    HALT_QUESTION_KINDS.includes(question.kind) &&
    unhalt !== null &&
    question.createdAt !== null &&
    Date.parse(unhalt.at) >= Date.parse(question.createdAt)
  return { ...question, causeEnded: ended ? { at: unhalt.at, by: 'unhalt' } : null }
}
