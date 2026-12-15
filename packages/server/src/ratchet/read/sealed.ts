/**
 * `sealed/state.json`: state.json as Ratchet last sealed it (FLOW.md F15.2; a release before it, such as da327fb,
 * keeps no copy). Its `integration` differs from state.json's exactly when state.json was edited by hand, for
 * example to follow a branch moved by hand (the 20 November stop): then `ratchet restore` puts the branch back to
 * this tip, which is what ratchet-view's guard names (issue `status-route-sealed-tip`).
 */
import type { ReadonlyFiles } from '../../module.ts'
import type { StateLayout } from '../paths.ts'
import { decodeJson } from './records.ts'

/** The integration tip in the sealed copy of state.json; null when there is no copy or it names none. */
export async function readSealedIntegration(files: ReadonlyFiles, layout: StateLayout): Promise<string | null> {
  const bytes = await files.read(layout.sealedState)
  if (bytes === null) return null
  const decoded = decodeJson(bytes)
  if (!decoded.ok || decoded.value === null || typeof decoded.value !== 'object') return null
  const { integration } = decoded.value as { integration?: unknown }
  return typeof integration === 'string' ? integration : null
}
