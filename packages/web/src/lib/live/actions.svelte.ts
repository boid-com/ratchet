/**
 * The actions a project offers (`GET /api/projects/:p/actions`, ARCHITECTURE §7.2): the catalogue decides
 * which buttons exist. An observe-only project, or a capability its Ratchet lacks, has no button at all.
 */
import { type ActionName, type ActionSpec, ActionSpecSchema } from '@ratchet-ui/shared'
import * as v from 'valibot'
import { nav } from '../nav/location.svelte.ts'
import { readForView } from './api.ts'

const ResponseSchema = v.object({ actions: v.array(ActionSpecSchema) })

export type Catalogue = Partial<Record<ActionName, ActionSpec>>

export interface ActionsState {
  readonly catalogue: Catalogue
  readonly problem: string | null
  /** The spec of an action when the project can run it now, else null. */
  available(name: ActionName): ActionSpec | null
}

/**
 * Load the catalogue of a project and reload it when `version()` changes (the project's mode). Call during
 * component initialisation. The past cannot be acted on: in history mode (`?at=`) no action is offered.
 */
export function useActions(
  projectId: () => string | null,
  version: () => unknown,
  at: () => string | null = () => nav.at,
): ActionsState {
  let catalogue = $state.raw<Catalogue>({})
  let problem = $state<string | null>(null)
  $effect(() => {
    const id = projectId()
    version()
    const moment = at()
    catalogue = {}
    problem = null
    if (id === null || moment !== null) return
    return readForView(
      `/api/projects/${encodeURIComponent(id)}/actions`,
      ResponseSchema,
      (answer) => {
        const next: Catalogue = {}
        for (const spec of answer.actions) next[spec.name] = spec
        catalogue = next
      },
      (message) => {
        problem = message
      },
    )
  })
  return {
    get catalogue() {
      return catalogue
    },
    get problem() {
      return problem
    },
    available(name) {
      const spec = catalogue[name]
      return spec?.available ? spec : null
    },
  }
}
