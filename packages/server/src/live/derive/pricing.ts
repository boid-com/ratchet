/**
 * Which of Ratchet's "frontier" calls are cloud-model calls (F-FU2 item 4). Ratchet charges every call of a
 * runner marked `frontier` against its daily budget, at an assumed price when the run reports none; it does
 * not know whether the runner is a cloud model. A scripted agent (a test or demo script) or a local agent
 * (a DSH worker on this machine) marked `frontier` is counted, and priced, as if it were one: the demo's
 * scripted reviewer showed "187 cloud-model calls, about $93.50". The interface never prices those calls.
 *
 * Only what is known to cost nothing is left unpriced: a DSH worker (`dsh` preset, the local model on this
 * machine) is local, and the sandbox tool's scripted agent (`tools/sandbox/agent.ts`, run by Node) is
 * scripted. Every other runner marked frontier is taken at Ratchet's word, a cloud model, also a shell or
 * Python script: that is the commonest way to wrap a cloud agent, and pricing real calls at nothing would
 * hide real money (lane R). Ratchet's counters cannot be split by runner, so when cloud and other runners
 * are both charged the figure is Ratchet's, with that said.
 */
import type { SpendPricing } from '@ratchet-ui/shared'
import type { ConfigFacts } from '../../ratchet/read/config.ts'

export type RunnerCost = 'cloud' | 'scripted' | 'local'

/** The sandbox tool's scripted agent (`tools/sandbox/index.ts` AGENT_SCRIPT), by the end of its path. */
const SCRIPTED_AGENT = /(^|[\\/])tools[\\/]sandbox[\\/]agent\.ts$/

export function runnerCost(runner: { preset: string | null; argv?: readonly string[] }): RunnerCost {
  if (runner.preset === 'dsh') return 'local'
  if (runner.preset === 'claude') return 'cloud'
  return (runner.argv ?? []).some((arg) => SCRIPTED_AGENT.test(arg)) ? 'scripted' : 'cloud'
}

/** How the project's charged ("frontier") runners that some role uses are priced. */
export function pricingOf(facts: ConfigFacts): SpendPricing {
  const used = new Set<string>()
  for (const value of Object.values(facts.roles)) {
    for (const name of Array.isArray(value) ? value : [value]) if (typeof name === 'string') used.add(name)
  }
  const charged = [...used].sort().flatMap((name) => {
    const runner = facts.runners[name]
    return runner?.frontier === true ? [{ runner: name, cost: runnerCost(runner) }] : []
  })
  const notCloud = charged.flatMap(({ runner, cost }) => (cost === 'cloud' ? [] : [{ runner, kind: cost }]))
  const cloud = charged.some(({ cost }) => cost === 'cloud')
  return {
    priced: cloud ? (notCloud.length > 0 ? 'mixed' : 'cloud') : notCloud.length > 0 ? 'none' : 'cloud',
    notCloud,
  }
}
