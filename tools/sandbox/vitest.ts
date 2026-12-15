/**
 * Vitest glue: sandboxes created through `useSandboxes()` are disposed after each test, whatever the
 * test's outcome.
 *
 *   const sandbox = useSandboxes()
 *   it('accepts a solved task', async () => {
 *     const s = await sandbox({ template: 'demo-lib' })
 *     ...
 *   })
 */
import { afterEach } from 'vitest'
import { createSandbox, type Sandbox, type SandboxOptions } from './index.ts'
import { buildScenario, type Scenario, type ScenarioName } from './scenarios.ts'

export function useSandboxes(): (options?: SandboxOptions) => Promise<Sandbox> {
  const made: Sandbox[] = []
  afterEach(async () => {
    const all = made.splice(0)
    await Promise.all(all.map((s) => s.dispose()))
  })
  return async (options) => {
    const s = await createSandbox(options)
    made.push(s)
    return s
  }
}

/** Like `useSandboxes`, for scenario builders: `const scenario = useScenarios(); await scenario('running')`. */
export function useScenarios(): (name: ScenarioName, options?: SandboxOptions) => Promise<Scenario> {
  const made: Scenario[] = []
  afterEach(async () => {
    const all = made.splice(0)
    await Promise.all(all.map((s) => s.sandbox.dispose()))
  })
  return async (name, options) => {
    const s = await buildScenario(name, options)
    made.push(s)
    return s
  }
}
