import { describe, expect, it } from 'vitest'
import { healthOf } from '../src/live/derive/health.ts'
import { pricingOf, runnerCost } from '../src/live/derive/pricing.ts'
import { type ConfigFacts, DEFAULT_CONFIG_FACTS } from '../src/ratchet/read/config.ts'

/**
 * F-FU2 item 4: Ratchet charges every call of a runner marked `frontier` and prices it as a cloud call. The
 * demo sandbox's scripted reviewer was marked so, and Health said "187 cloud-model calls, about $93.50".
 * Scripted and local agents are never priced as cloud calls.
 */
const runner = (preset: string | null, argv: string[] = [], frontier = true) => ({
  preset,
  frontier,
  where: null,
  format: null,
  model: null,
  argv,
})
/** The sandbox tool's scripted agent, as `tools/sandbox/index.ts` writes it. */
const SCRIPTED = runner('command', [
  '/home/operator/.nvm/versions/node/v24/bin/node',
  '/home/operator/projects/ratchet-ui/.claude/worktrees/x/tools/sandbox/agent.ts',
  '--plan',
  '/tmp/s/agents/plan.json',
  '--format',
  'claude-stream',
])
/** The real run's judge (`/home/operator/projects/sample-workspace/.ratchet/config.json`). */
const JUDGE = runner('command', ['/home/operator/.local/bin/claude', '--print', '--output-format', 'stream-json'])

function facts(runners: ConfigFacts['runners'], roles: Partial<ConfigFacts['roles']>): ConfigFacts {
  return { ...DEFAULT_CONFIG_FACTS, runners, roles: { ...DEFAULT_CONFIG_FACTS.roles, ...roles } }
}

describe('which runners are cloud models', () => {
  it('leaves unpriced only what is known to cost nothing: the sandbox tool’s scripted agent and a DSH worker', () => {
    expect(runnerCost(SCRIPTED)).toBe('scripted')
    // The demo sandbox's reviewer, as lane I's demo checkout writes it.
    expect(
      runnerCost(
        runner('command', [
          '/home/operator/src/mac/.tooling/node/bin/node',
          '/home/operator/projects/ratchet-ui/var/demo/checkout/tools/sandbox/agent.ts',
        ]),
      ),
    ).toBe('scripted')
    expect(runnerCost(runner('dsh'))).toBe('local')

    expect(runnerCost(JUDGE)).toBe('cloud')
    expect(runnerCost(runner('claude'))).toBe('cloud')
    expect(runnerCost(runner('command', ['nice', '-n', '10', 'codex', 'exec', '--json']))).toBe('cloud')
    // Scripts wrapping a cloud agent are the commonest case: never priced at nothing (lane R's rows).
    expect(runnerCost(runner('command', ['bash', '/home/operator/bin/review-with-claude.sh']))).toBe('cloud')
    expect(runnerCost(runner('command', ['python3', '/home/operator/agents/reviewer.py']))).toBe('cloud')
    expect(runnerCost(runner('command', ['node', '/home/operator/bin/codex-wrapper.mjs']))).toBe('cloud')
    // Another command marked frontier is taken at Ratchet's word.
    expect(runnerCost(runner('command', ['/opt/bin/some-agent', '--run']))).toBe('cloud')
    expect(runnerCost(runner('command', ['node', '/elsewhere/agent.ts']))).toBe('cloud')
  })

  it('prices nothing when every charged runner is scripted or local; says which when they are mixed', () => {
    // The demo sandbox as it was this morning: a scripted worker (not charged) and a scripted reviewer marked frontier.
    const demo = facts(
      { worker: { ...SCRIPTED, frontier: false }, reviewer: SCRIPTED },
      { worker: ['worker'], verifier: 'reviewer' },
    )
    expect(pricingOf(demo)).toEqual({ priced: 'none', notCloud: [{ runner: 'reviewer', kind: 'scripted' }] })

    // The real run: a local DSH worker (not charged) and Claude as the judge.
    const real = facts(
      { local: runner('dsh', [], false), judge: JUDGE },
      { worker: ['local'], planner: 'judge', verifier: 'judge', auditor: 'judge' },
    )
    expect(pricingOf(real)).toEqual({ priced: 'cloud', notCloud: [] })

    const mixed = facts(
      { judge: JUDGE, reviewer: SCRIPTED, spare: SCRIPTED },
      { planner: 'judge', verifier: 'reviewer' },
    )
    // A runner no role uses is not charged.
    expect(pricingOf(mixed)).toEqual({ priced: 'mixed', notCloud: [{ runner: 'reviewer', kind: 'scripted' }] })
  })

  it('Health carries the pricing with Ratchet’s counters (the demo: 187 calls, $93.50 assumed, none of it money)', () => {
    const now = new Date('2026-11-19T06:00:00.000Z')
    const demo = facts({ reviewer: SCRIPTED }, { verifier: 'reviewer' })
    const health = healthOf({
      tasks: [],
      events: [],
      firstAt: null,
      state: { budget: { day: '2026-11-19', frontierCalls: 187, frontierUsd: 93.5 } } as never,
      facts: demo,
      now,
    })
    expect(health.frontierToday).toMatchObject({
      calls: 187,
      usd: 93.5,
      pricing: { priced: 'none', notCloud: [{ runner: 'reviewer', kind: 'scripted' }] },
    })
  })
})
