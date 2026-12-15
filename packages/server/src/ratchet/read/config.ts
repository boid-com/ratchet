/**
 * `config.json`: the redacted document (shown on the Settings page, SET-2) and the facts the server
 * computes with (limits, timeouts, roles, runners). Defaults are Ratchet's (`config.mjs` DEFAULTS, release
 * da327fb), so a project that leaves a setting out reads as Ratchet would run it.
 */
import { type ActivityKind, parseRecord } from '@ratchet-ui/shared'
import * as v from 'valibot'
import { redactConfig } from '../../redact.ts'
import { type Bytes, decodeJson } from './records.ts'

const num = (fallback: number) => v.fallback(v.optional(v.number(), fallback), fallback)
const str = (fallback: string) => v.fallback(v.optional(v.string(), fallback), fallback)
const strOrNull = v.fallback(v.optional(v.nullable(v.string()), null), null)
const bool = (fallback: boolean) => v.fallback(v.optional(v.boolean(), fallback), fallback)
const section = <TEntries extends v.ObjectEntries>(entries: TEntries) => {
  const schema = v.object(entries)
  const defaults = v.parse(schema, {})
  return v.fallback(v.optional(schema, defaults), defaults)
}
const timeout = (fallback: number) => section({ timeoutSec: num(fallback) })

const RunnerSchema = v.object({
  preset: strOrNull,
  frontier: bool(false),
  /** The command of a `command` runner: tells a cloud agent's CLI from a script (`live/derive/pricing.ts`). */
  argv: v.fallback(v.optional(v.array(v.string()), []), []),
  where: strOrNull,
  format: strOrNull,
  model: strOrNull,
})

const ConfigFactsSchema = v.object({
  mainBranch: str('main'),
  integrationBranch: str('ratchet/integration'),
  worktreeRoot: str(''),
  project: section({
    setup: timeout(600),
    regression: section({
      timeoutSec: num(1200),
      schedule: str('every-attempt'),
      batch: section({ minutes: num(60), accepted: num(5) }),
    }),
  }),
  goal: timeout(600),
  roles: section({
    worker: v.fallback(v.optional(v.array(v.string()), []), []),
    planner: strOrNull,
    verifier: strOrNull,
    auditor: strOrNull,
    coach: strOrNull,
    manager: strOrNull,
  }),
  manager: section({ intervalMinutes: num(60), timeoutSec: num(600) }),
  coach: timeout(600),
  runners: v.fallback(v.optional(v.record(v.string(), v.fallback(RunnerSchema, v.parse(RunnerSchema, {}))), {}), {}),
  limits: section({ attemptSeconds: num(2700), maxOutputBytes: num(20_000_000) }),
  monitor: section({
    pollSeconds: num(15),
    killGraceSeconds: num(10),
    stallSeconds: num(1200),
    silenceSeconds: num(1800),
  }),
  tick: section({ maxSeconds: num(3300), maxAttempts: num(4) }),
  parallel: section({
    max: num(1),
    pipeline: bool(false),
    inFlight: num(3),
    /** Repository paths two flows may not both be able to edit at once (`tick.mjs` startOne). */
    serializePaths: v.fallback(v.optional(v.array(v.string()), []), []),
    /** RR-10: files tasks only add to at the end; Ratchet merges them and does not keep two flows apart for them. */
    appendOnlyPaths: v.fallback(v.optional(v.array(v.string()), []), []),
  }),
  verification: section({ mode: str('required'), timeoutSec: num(1200) }),
  audit: timeout(1200),
  plan: section({ timeoutSec: num(1800), approval: str('human'), auto: bool(false) }),
  brief: section({ decisionsMaxChars: num(6000), goalMaxChars: num(4000) }),
  sizing: section({
    sample: num(10),
    budget: section({ toolCalls: v.fallback(v.optional(v.nullable(v.number()), null), null) }),
  }),
  progress: section({ noProgressFailedAttempts: num(8) }),
  budget: section({
    frontier: section({
      maxCallsPerDay: num(40),
      maxUsdPerDay: num(20),
      reserveCalls: num(0),
      reserveUsd: num(0),
      assumeUsdPerCall: num(0.5),
    }),
  }),
  journal: section({ maxBytes: num(5_000_000), keep: num(5) }),
  /**
   * RS-1 S10: whether anybody is told of a stop. `cmd` is read only to say whether it is set: it may hold a
   * secret and never leaves the server. `haltRepeatMinutes` and `stallMinutes` are FL-17's (FLOW.md F17.4).
   */
  notify: section({ cmd: str(''), haltRepeatMinutes: num(30), stallMinutes: num(0) }),
  mission: section({
    enforce: bool(false),
    /** The mission's requirements by id: what tasks map to when no discovery plan is approved. */
    requirements: v.fallback(
      v.optional(
        v.record(
          v.string(),
          v.object({
            source: strOrNull,
            disposition: str('required'),
            acceptance: v.fallback(v.optional(v.array(v.string()), []), []),
          }),
        ),
        {},
      ),
      {},
    ),
  }),
})
export type ConfigFacts = v.InferOutput<typeof ConfigFactsSchema>

export interface ProjectConfig {
  /** The whole configuration with every secret replaced (ARCHITECTURE §9.4). */
  redacted: unknown
  facts: ConfigFacts
  problem?: string
}

/** Read `config.json`. A missing or unreadable file yields Ratchet's defaults and a `problem`. */
export function readConfig(bytes: Bytes | null): ProjectConfig {
  if (bytes === null)
    return { redacted: null, facts: v.parse(ConfigFactsSchema, {}), problem: 'config.json is missing' }
  const decoded = decodeJson(bytes)
  if (!decoded.ok) {
    return {
      redacted: null,
      facts: v.parse(ConfigFactsSchema, {}),
      problem: `config.json is not valid JSON (${decoded.error})`,
    }
  }
  const redacted = redactConfig(decoded.value)
  const facts = parseRecord(ConfigFactsSchema, decoded.value)
  return { redacted, facts }
}

/** Ratchet's default configuration facts (a project whose `config.json` cannot be read). */
export const DEFAULT_CONFIG_FACTS: ConfigFacts = v.parse(ConfigFactsSchema, {})

/** The time limit of an activity kind, in seconds, as Ratchet enforces it; null when it has none. */
/**
 * The paths Ratchet keeps two flows apart for (`append-only.mjs` serializedPaths): `parallel.serializePaths` without
 * the append-only ones, which it merges at integration instead (RR-10).
 */
export function serializedPaths(facts: ConfigFacts): string[] {
  const merged = facts.parallel.appendOnlyPaths
  return facts.parallel.serializePaths.filter((path) => !merged.includes(path))
}

export function activityLimitSeconds(facts: ConfigFacts, kind: ActivityKind): number | null {
  switch (kind) {
    case 'worker':
      return facts.limits.attemptSeconds
    case 'verify':
    case 'canary':
      return facts.verification.timeoutSec
    case 'plan':
    case 'split':
    case 'sizing':
      return facts.plan.timeoutSec
    case 'audit':
      return facts.audit.timeoutSec
    case 'coach':
      return facts.coach.timeoutSec
    case 'manager':
      return facts.manager.timeoutSec
    case 'regression':
    case 'baseline':
      return facts.project.regression.timeoutSec
    case 'setup':
      return facts.project.setup.timeoutSec
    case 'goal-check':
      return facts.goal.timeoutSec
    default:
      return null
  }
}

/** Whether a runner is a frontier runner (`serve.mjs` runnerKind). */
export function runnerKind(facts: ConfigFacts, runner: string | null): 'local' | 'frontier' | null {
  if (runner === null) return null
  return facts.runners[runner]?.frontier === true ? 'frontier' : 'local'
}
