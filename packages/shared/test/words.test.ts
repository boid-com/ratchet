import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import type { ConfigKey } from '../src/index.ts'
import {
  ACTIVITY_KINDS,
  ACTIVITY_ROLE_WORDS,
  ACTIVITY_WORDS,
  ALERT_KINDS,
  ALERT_WORDS,
  BOARD_COLUMN_OF,
  BOARD_COLUMN_WORDS,
  BOARD_COLUMNS,
  CONFIG_KEY_WORDS,
  CONFIG_KEYS,
  DECISION_KINDS,
  DIRECTIVE_KINDS,
  DIRECTIVE_WORDS,
  DOCTOR_CHECK_WORDS,
  ELEMENT_STATE_WORDS,
  ELEMENT_STATES,
  ERROR_CODE_WORDS,
  ERROR_CODES,
  EXPLAINED_QUESTION_KINDS,
  FAILURE_CLASS_WORDS,
  FAILURE_CLASSES,
  FOREIGN_CAUSE_WORDS,
  HOLD_KINDS,
  HOLD_WORDS,
  IDLE_REASON_WORDS,
  IDLE_REASONS,
  INTERNAL_TERMS,
  internalTermsIn,
  KILL_REASON_WORDS,
  KILL_REASONS,
  NOTICE_KINDS,
  NOTICE_WORDS,
  NOTIFY_EVENT_WORDS,
  NOTIFY_SET_WORDS,
  OUTCOME_WORDS,
  OUTCOMES,
  PROJECT_MODE_WORDS,
  PROJECT_MODES,
  QUESTION_EXPLAIN_WORDS,
  QUESTION_KIND_WORDS,
  QUESTION_KINDS,
  QUESTION_LANE_WORDS,
  QUESTION_LANES,
  QUESTION_PAST_WORDS,
  QUESTION_REMEDY_WORDS,
  QUESTION_WAITS_WORDS,
  questionFactsSentence,
  READONLY_LIMIT_WORDS,
  READONLY_LIMITS,
  RELEASE_MISMATCH_WORDS,
  RELEASE_MISMATCHES,
  RUN_STATE_WORDS,
  RUN_STATES,
  SETTING_CHOICE_WORDS,
  SETTING_GROUP_WORDS,
  SETTING_GROUPS,
  SETTING_MISSING_WORDS,
  SETTING_SPECS,
  SETTING_WHAT_WORDS,
  STANDING_HOLDS_UP_WORDS,
  STANDING_KINDS,
  settingProblem,
  TASK_FLAG_WORDS,
  TASK_FLAGS,
  TASK_STATUS_WORDS,
  TASK_STATUSES,
  tryWords,
  UNKNOWN,
  VERSION_SOURCE_WORDS,
  VERSION_SOURCES,
  WAIT_KIND_WORDS,
  WAIT_KINDS,
} from '../src/index.ts'

/** Every closed list, with the table of its words and whether the list admits Ratchet's `unknown`. */
const TABLES: [string, readonly string[], Readonly<Record<string, string>>, boolean][] = [
  ['activity kinds', ACTIVITY_KINDS, ACTIVITY_WORDS, true],
  ['activity roles', ACTIVITY_KINDS, ACTIVITY_ROLE_WORDS, true],
  ['outcomes', OUTCOMES, OUTCOME_WORDS, true],
  ['kill reasons', KILL_REASONS, KILL_REASON_WORDS, true],
  ['question kinds', [...QUESTION_KINDS, ...DECISION_KINDS], QUESTION_KIND_WORDS, true],
  ['question lanes', QUESTION_LANES, QUESTION_LANE_WORDS, false],
  ['hold kinds', HOLD_KINDS, HOLD_WORDS, true],
  ['notice kinds', NOTICE_KINDS, NOTICE_WORDS, true],
  ['task statuses', TASK_STATUSES, TASK_STATUS_WORDS, true],
  ['board columns', BOARD_COLUMNS, BOARD_COLUMN_WORDS, false],
  ['run states', RUN_STATES, RUN_STATE_WORDS, false],
  ['idle reasons', IDLE_REASONS, IDLE_REASON_WORDS, false],
  ['failure classes', FAILURE_CLASSES, FAILURE_CLASS_WORDS, false],
  ['wait kinds', WAIT_KINDS, WAIT_KIND_WORDS, false],
  ['alert kinds', ALERT_KINDS, ALERT_WORDS, false],
  ['project modes', PROJECT_MODES, PROJECT_MODE_WORDS, false],
  ['element states', ELEMENT_STATES, ELEMENT_STATE_WORDS, true],
  ['task flags', TASK_FLAGS, TASK_FLAG_WORDS, false],
  ['directive kinds', DIRECTIVE_KINDS, DIRECTIVE_WORDS, false],
  ['directive version sources', VERSION_SOURCES, VERSION_SOURCE_WORDS, false],
  ['configuration keys', CONFIG_KEYS, CONFIG_KEY_WORDS, false],
  ['setting groups', SETTING_GROUPS, SETTING_GROUP_WORDS, false],
  ['release mismatches', RELEASE_MISMATCHES, RELEASE_MISMATCH_WORDS, false],
  ['read-only limits', READONLY_LIMITS, READONLY_LIMIT_WORDS, false],
  ['error codes', ERROR_CODES, ERROR_CODE_WORDS, false],
  ['what a question the run stands on holds up (ruling 39)', STANDING_KINDS, STANDING_HOLDS_UP_WORDS, false],
]

describe('WP A1.3: words for every code', () => {
  it.each(TABLES)('%s: every code has words, and the table has no stray code', (_name, list, table, unknown) => {
    const codes = unknown ? [...list, UNKNOWN] : [...list]
    for (const code of codes) expect(table[code], code).toMatch(/\S/)
    expect(Object.keys(table).sort()).toEqual([...codes].sort())
  })

  it.each(TABLES)('%s: primary wording uses none of Ratchet’s internal terms', (_name, _list, table) => {
    for (const [code, words] of Object.entries(table)) expect(internalTermsIn(words), `${code}: ${words}`).toEqual([])
  })

  it('detects an internal term at the start of a word, as Ratchet does', () => {
    expect(internalTermsIn('the gated attempt was held')).toEqual(['gate', 'attempt'])
    expect(internalTermsIn('a reviewer looked')).toEqual([])
    expect(INTERNAL_TERMS).toContain('escalation')
  })

  it('places every task status on the board', () => {
    for (const status of [...TASK_STATUSES, UNKNOWN] as const) expect(BOARD_COLUMNS).toContain(BOARD_COLUMN_OF[status])
  })

  it('describes a try with Ratchet’s precedence: success, then kill reason, then outcome', () => {
    expect(tryWords(null)).toBe('not tried yet')
    expect(tryWords({ outcome: null, killReason: null })).toBe('running now')
    expect(tryWords({ outcome: 'accepted', killReason: 'timeout' })).toBe(OUTCOME_WORDS.accepted)
    expect(tryWords({ outcome: 'aborted', killReason: 'halt' })).toBe(KILL_REASON_WORDS.halt)
    // CORE-6: a try cancelled by hand says so, not "stopped by a run monitor".
    expect(tryWords({ outcome: 'aborted', killReason: 'cancel' })).toBe(KILL_REASON_WORDS.cancel)
    expect(tryWords({ outcome: 'verify-fail', killReason: null })).toBe(OUTCOME_WORDS['verify-fail'])
  })
})

describe('every health check the vendored Ratchet lists has words (NX-23)', () => {
  it('in DOCTOR_CHECK_WORDS, each id of the table in doctor.mjs', () => {
    const source = readFileSync(
      fileURLToPath(new URL('../../../vendor/dsh-plugins/ratchet/src/doctor.mjs', import.meta.url)),
      'utf8',
    )
    const ids = [...source.matchAll(/^ \* \| `([a-z-]+)`/gm)].flatMap((match) =>
      match[1] === undefined ? [] : [match[1]],
    )
    expect(ids).toEqual(expect.arrayContaining(['git', 'experimental', 'stewardship-tests']))
    expect(ids.filter((id) => DOCTOR_CHECK_WORDS[id] === undefined)).toEqual([])
  })
})

describe('setting names say what Ratchet does with them (lane R review, item 7)', () => {
  it('in-flight tries, unfinished planned tasks, and a worker whose files stop changing', () => {
    // tick.mjs: up to parallel.inFlight attempt flows at once (working, gated, reviewed, integrated).
    expect(CONFIG_KEY_WORDS['parallel.inFlight']).toBe(
      'Tries in progress at once (working, checked or reviewed), at most',
    )
    // planner.mjs: PLANNED_WORK = ready, running, gated, proposed.
    expect(CONFIG_KEY_WORDS['plan.maxPending']).toBe('Unfinished tasks before the planner stops adding, at most')
    // monitor.mjs: "Stall: the content hash has not changed for stallSeconds (workers only)".
    expect(READONLY_LIMIT_WORDS['monitor.stallSeconds']).toBe('A worker whose files stop changing is stopped after')
  })
})

describe('the options of FL-12 to FL-17 are the vendored Ratchet’s, in plain words (RS-3)', () => {
  const keys = (Object.keys(SETTING_SPECS) as ConfigKey[]).filter((key) => SETTING_SPECS[key].capability !== undefined)
  const vendored = async () =>
    (await import(fileURLToPath(new URL('../../../vendor/dsh-plugins/ratchet/src/config.mjs', import.meta.url)))) as {
      DEFAULTS: Record<string, unknown>
      validateConfig(raw: unknown): unknown
    }
  /** `{ a: { b: value } }` for `a.b`, as config.json holds it. */
  const nested = (key: string, value: unknown) =>
    key
      .split('.')
      .reverse()
      .reduce<unknown>((inner, part) => ({ [part]: inner }), value) as Record<string, unknown>
  const at = (doc: unknown, key: string) =>
    key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown>)[part], doc)

  /** Plain words use none of Ratchet's internal terms; a command it names, in quotes, is the command. */
  const plain = (words: string) => internalTermsIn(words.replace(/“[^”]*”/g, ''))

  it('every one says what it does, and every choice has a name and its meaning, in plain words', () => {
    for (const words of [
      NOTIFY_SET_WORDS,
      SETTING_MISSING_WORDS,
      QUESTION_PAST_WORDS.lead,
      FOREIGN_CAUSE_WORDS,
      QUESTION_PAST_WORDS.rest,
      ...Object.values(NOTIFY_EVENT_WORDS),
    ])
      expect(plain(words), words).toEqual([])
    expect(keys.sort()).toEqual(
      [
        'agentCommands.contain',
        'goalClaims.mode',
        'limits.onCrashLoop',
        'limits.onOutsideEdit',
        'notify.haltRepeatMinutes',
        'notify.stallMinutes',
        'plan.maxRefusedPlans',
        'project.regression.onForeign',
        'requirementLinks.mode',
      ].sort(),
    )
    for (const key of keys) {
      expect(SETTING_WHAT_WORDS[key], key).toMatch(/\S/)
      expect(plain(SETTING_WHAT_WORDS[key] ?? ''), key).toEqual([])
      const spec = SETTING_SPECS[key]
      if (spec.kind !== 'choice') continue
      expect(Object.keys(SETTING_CHOICE_WORDS[key] ?? {}).sort(), key).toEqual([...(spec.choices ?? [])].sort())
      for (const words of Object.values(SETTING_CHOICE_WORDS[key] ?? {})) {
        expect(words.label, key).toMatch(/\S/)
        expect(words.means, key).toMatch(/\S/)
        expect(plain(`${words.label} ${words.means}`), key).toEqual([])
      }
    }
  })

  it('a stop for an outside change puts back what was changed by hand, and trust is the exception (lane R, RS3-M1, RS3-L1)', () => {
    // `trust` accepts nothing for a branch moved by hand (the next cycle stops again), and trust of an edited
    // state.json accepts everything it records, a moved branch included (20 November): put back first.
    const stop = SETTING_CHOICE_WORDS['limits.onOutsideEdit']?.halt?.means ?? ''
    expect(stop).toContain(
      'a record or the branch changed by hand is put back (“ratchet restore”, once the run’s Ratchet has it)',
    )
    expect(stop).toContain(
      'if an edit to a record is right, “ratchet trust” accepts it as it is, with everything it records',
    )
    expect(stop).toMatch(/then “ratchet unhalt”\.$/)
    expect(stop).not.toMatch(/accepts the change \(“ratchet trust”/)
  })

  it('defaults, choices and bounds are the ones the vendored Ratchet has and accepts', async () => {
    const { DEFAULTS, validateConfig } = await vendored()
    const accepts = (key: string, value: unknown) => {
      try {
        // The smallest configuration Ratchet accepts, with this one option.
        validateConfig({ version: 1, verification: { mode: 'off' }, ...nested(key, value) })
        return true
      } catch {
        return false
      }
    }
    for (const key of keys) {
      const spec = SETTING_SPECS[key]
      expect(spec.fallback, key).toEqual(at(DEFAULTS, key))
      if (spec.kind === 'choice') {
        for (const choice of spec.choices ?? []) {
          expect(accepts(key, choice), `${key} ${choice}`).toBe(true)
          expect(settingProblem(key, choice, []), `${key} ${choice}`).toBeNull()
        }
        expect(accepts(key, 'maybe'), key).toBe(false)
        expect(settingProblem(key, 'maybe', [])).toBe('Choose one of the options.')
      } else {
        const { min = 0, max } = spec
        expect(max, key).toBeDefined()
        for (const fine of [min, max]) expect(accepts(key, fine), `${key} ${fine}`).toBe(true)
        for (const out of [min - 1, (max ?? 0) + 1]) {
          expect(accepts(key, out), `${key} ${out}`).toBe(false)
          expect(settingProblem(key, out, []), `${key} ${out}`).not.toBeNull()
        }
      }
    }
  })
})

describe('the flow packages’ question kinds explain themselves (RS-3)', () => {
  /** Plain words use none of Ratchet's internal terms; a command it names, in quotes, is the command. */
  const plain = (words: string) => internalTermsIn(words.replace(/“[^”]*”/g, ''))

  it('each kind says what it means, who must act, and what ends it, in plain words; commands apart', () => {
    expect([...EXPLAINED_QUESTION_KINDS].sort()).toEqual([
      'ambiguity',
      'foreign-set-aside',
      'goal-claim',
      'plan-refused',
    ])
    for (const kind of EXPLAINED_QUESTION_KINDS) {
      expect(plain(QUESTION_EXPLAIN_WORDS[kind]), kind).toEqual([])
      expect(plain(QUESTION_WAITS_WORDS[kind].words), kind).toEqual([])
      expect(QUESTION_REMEDY_WORDS[kind].length, kind).toBeGreaterThan(0)
      for (const step of QUESTION_REMEDY_WORDS[kind]) {
        expect(plain(step.words), `${kind}: ${step.words}`).toEqual([])
        if (step.command !== undefined) expect(step.command, kind).toMatch(/^ratchet [a-z]/)
      }
    }
    // Planning waits for a person on a refused plan and on a claim; set-aside work and a doubt wait for nobody.
    expect(EXPLAINED_QUESTION_KINDS.filter((kind) => QUESTION_WAITS_WORDS[kind].waits).sort()).toEqual([
      'goal-claim',
      'plan-refused',
    ])
  })

  it('a summary’s second sentence says what happened, in plain words', () => {
    const sentences = [
      questionFactsSentence({ kind: 'plan-refused', count: 1, plans: [] }),
      questionFactsSentence({ kind: 'plan-refused', count: 3, plans: [] }),
      questionFactsSentence({ kind: 'foreign-set-aside', setAside: [] }),
      questionFactsSentence({ kind: 'goal-claim', plan: 2, audit: null, gaps: [], handbacks: 0 }),
      questionFactsSentence({ kind: 'goal-claim', plan: 2, audit: 1, gaps: [], handbacks: 0 }),
      questionFactsSentence({ kind: 'goal-claim', plan: 2, audit: 1, gaps: ['R1'], handbacks: 1 }),
    ]
    for (const sentence of sentences) expect(plain(sentence ?? ''), String(sentence)).toEqual([])
    expect(sentences[1]).toBe('3 plans in a row admitted nothing: Ratchet refused every task they proposed.')
    expect(sentences[5]).toBe(
      'The planner proposed no task, but the requirement audit found one requirement not working yet.',
    )
    // A reviewer's doubt is its own summary.
    expect(questionFactsSentence({ kind: 'ambiguity', attempt: 1 })).toBeNull()
  })

  it('the commands are the ones Ratchet’s own suggestions name', () => {
    const commands = EXPLAINED_QUESTION_KINDS.flatMap((kind) => QUESTION_REMEDY_WORDS[kind])
      .map((step) => step.command)
      .filter((command): command is string => command !== undefined)
    expect(commands).toEqual([
      'ratchet plan --guidance "<what to do instead>"',
      'ratchet resume',
      'ratchet integration adopt <commit>',
      'ratchet task contract <task> --contract-ref <commit>',
      'ratchet pause',
      'ratchet audit requirements --show last',
    ])
  })
})
