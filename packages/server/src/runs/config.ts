/**
 * What the run index needs from a project's `config.json`: each runner's runtime, stream format and DSH
 * home, which runner each role uses, and each role's time limit. Read leniently (thirteen releases wrote
 * configurations; RULINGS 8). Environment values are used here to find files and never leave this module.
 */
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import type { Runtime } from '@ratchet-ui/shared'

export interface RunnerInfo {
  runtime: Runtime
  /** The stream format Ratchet parses the runner's stdout with: `dsh-json`, `claude-stream-json` or `text`. */
  format: 'dsh-json' | 'claude-stream-json' | 'text'
  /** Where a `dsh` runner's sessions live (RULINGS 15); null for other presets. */
  dshHome: string | null
}

export interface RunConfig {
  runners: Record<string, RunnerInfo>
  /** `config.roles`: the runner (or worker ladder) per Ratchet role. */
  roles: Record<string, string[]>
  /** Time limit per Ratchet role, in seconds. */
  limits: Record<string, number | null>
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
const num = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null)

export function readRunConfig(raw: unknown, home = homedir()): RunConfig {
  const config = isRecord(raw) ? raw : {}
  const projectEnv = isRecord(config.env) ? config.env : {}
  const runners: Record<string, RunnerInfo> = {}
  for (const [name, value] of Object.entries(isRecord(config.runners) ? config.runners : {})) {
    if (!isRecord(value)) continue
    runners[name] = runnerInfo(value, projectEnv, home)
  }
  const roles: Record<string, string[]> = {}
  for (const [role, value] of Object.entries(isRecord(config.roles) ? config.roles : {})) {
    if (typeof value === 'string') roles[role] = [value]
    else if (Array.isArray(value)) roles[role] = value.filter((item): item is string => typeof item === 'string')
  }
  const section = (key: string) => (isRecord(config[key]) ? (config[key] as Record<string, unknown>) : {})
  return {
    runners,
    roles,
    limits: {
      worker: num(section('limits').attemptSeconds),
      planner: num(section('plan').timeoutSec),
      verifier: num(section('verification').timeoutSec),
      auditor: num(section('audit').timeoutSec),
      coach: num(section('coach').timeoutSec),
      manager: num(section('manager').timeoutSec),
    },
  }
}

function runnerInfo(runner: Record<string, unknown>, projectEnv: Record<string, unknown>, home: string): RunnerInfo {
  const preset = runner.preset
  if (preset === 'dsh') {
    const env = isRecord(runner.env) ? runner.env : {}
    const dshHome =
      typeof env.DSH_HOME === 'string'
        ? env.DSH_HOME
        : typeof projectEnv.DSH_HOME === 'string'
          ? projectEnv.DSH_HOME
          : join(home, '.dsh')
    return { runtime: 'dsh', format: 'dsh-json', dshHome }
  }
  if (preset === 'claude') return { runtime: 'claude', format: 'claude-stream-json', dshHome: null }
  const format = runner.format === 'dsh-json' || runner.format === 'claude-stream-json' ? runner.format : 'text'
  const program = Array.isArray(runner.argv) && typeof runner.argv[0] === 'string' ? basename(runner.argv[0]) : ''
  return { runtime: program === 'codex' ? 'codex' : 'command', format, dshHome: null }
}

/**
 * The DSH session stores a project's runs write to (`<DSH_HOME>/sessions` of each `dsh` runner). The
 * project's read-only file layer must include them among its roots for worker transcripts to be found.
 */
export function dshSessionRoots(raw: unknown, home = homedir()): string[] {
  const homes = Object.values(readRunConfig(raw, home).runners).map((runner) => runner.dshHome)
  return [...new Set(homes.filter((dshHome) => dshHome !== null).map((dshHome) => join(dshHome, 'sessions')))]
}
