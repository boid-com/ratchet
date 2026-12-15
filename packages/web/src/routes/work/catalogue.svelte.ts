/**
 * The action catalogue of one project (`GET /api/projects/:p/actions`): which actions this project can run
 * now, and why not. Buttons render from it (lane D's `CommandButton` hides what is unavailable); the board
 * uses it to enable dragging only where re-prioritising exists (WRK-4).
 */
import { type ActionName, type ActionSpec, ActionSpecSchema, parse } from '@ratchet-ui/shared'
import * as v from 'valibot'
import { nav } from '../../lib/nav/location.svelte.ts'

const ListSchema = v.object({ actions: v.array(ActionSpecSchema) })

export class Catalogue {
  readonly project: string
  specs = $state.raw<ReadonlyMap<ActionName, ActionSpec>>(new Map())
  status = $state<'loading' | 'ready' | 'error'>('loading')

  constructor(project: string) {
    this.project = project
  }

  spec(name: ActionName): ActionSpec | undefined {
    return this.specs.get(name)
  }

  /** Whether the action can run on this project now. */
  available(name: ActionName): boolean {
    return this.specs.get(name)?.available === true
  }

  async load(fetcher: typeof fetch = (input, init) => fetch(input, init)): Promise<void> {
    try {
      const response = await fetcher(`/api/projects/${encodeURIComponent(this.project)}/actions`)
      const parsed = response.ok ? parse(ListSchema, await response.json()) : null
      if (parsed === null) {
        this.status = 'error'
        return
      }
      this.specs = new Map(parsed.actions.map((spec) => [spec.name, spec]))
      this.status = 'ready'
    } catch {
      this.status = 'error'
    }
  }
}

/**
 * The catalogue of a project for the calling component's life; reloads when the id changes. While the page
 * shows the past (`?at=`, REV-8) it is empty: nothing can be done to a moment that has gone.
 */
export function useCatalogue(
  id: () => string | null,
  past: () => boolean = () => nav.at !== null,
): { readonly current: Catalogue | null } {
  let catalogue = $state.raw<Catalogue | null>(null)
  $effect.pre(() => {
    const project = id()
    if (project === null) {
      catalogue = null
      return
    }
    const next = new Catalogue(project)
    catalogue = next
    if (past()) next.status = 'ready'
    else void next.load()
  })
  return {
    get current() {
      return catalogue
    },
  }
}
