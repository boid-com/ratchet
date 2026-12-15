/** Types of the parts of `lib.js` that the end-to-end test drives against a real Ratchet UI server. */
import type { Run } from './remedies.js'

export interface Config {
  uiUrl: string | null
  token: string | null
  readToken: string | null
  project: string | null
  problem: string | null
  [setting: string]: unknown
}
/** The bridge to the UI server; its methods are the plugin's own. */
export interface Bridge {
  readonly knownProject: string | null
}
export declare function readConfig(raw: unknown): Config
export declare function createBridge(config: Config, options?: { fetchImpl?: typeof fetch; timeoutMs?: number }): Bridge
export declare function createRunFacts(
  bridge: Bridge,
  config: Config,
  options?: { maxAgeMs?: number; timeoutMs?: number; now?: () => number },
): () => Promise<Run>
