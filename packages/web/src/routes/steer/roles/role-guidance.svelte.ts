/**
 * Guidance to the planner or the manager (PRODUCT GDN-4; lane D's guidance service): the messages sent to one
 * role, newest first, the check of a draft and sending it. Sending runs the role now (`plan.guidance`,
 * `manager.now`); the message then names the plan or review it ran with (`roleRun`).
 */
import { type Guidance, GuidanceSchema } from '@ratchet-ui/shared'
import * as v from 'valibot'
import { api, errorWords } from '../../../lib/live/api.ts'
import type { GuidanceSender } from '../../task/guidance/guidance.svelte.ts'
import { folded } from '../refetch.ts'

export type GuidedRole = 'planner' | 'manager'

const ListSchema = v.object({ guidance: v.array(GuidanceSchema) })

type Load<T> = { status: 'loading' } | { status: 'ready'; value: T } | { status: 'error'; problem: string }

export class RoleGuidance implements GuidanceSender {
  readonly projectId: string
  readonly role: GuidedRole
  list = $state<Load<Guidance[]>>({ status: 'loading' })

  constructor(projectId: string, role: GuidedRole) {
    this.projectId = projectId
    this.role = role
  }

  get #path(): string {
    return `/api/projects/${encodeURIComponent(this.projectId)}/guidance`
  }

  /** The role's messages, newest first; calls that arrive meanwhile fold into one more fetch. */
  readonly load = folded(async () => {
    try {
      const answer = await api.get(`${this.#path}?target=${this.role}`, ListSchema)
      this.list = { status: 'ready', value: [...answer.guidance].reverse() }
    } catch (error) {
      if (this.list.status !== 'ready') this.list = { status: 'error', problem: errorWords(error) }
    }
  })

  check(text: string): Promise<Guidance> {
    return api.post(this.#path, { target: { kind: this.role }, text, check: true }, GuidanceSchema)
  }

  async send(text: string): Promise<Guidance> {
    const sent = await api.post(this.#path, { target: { kind: this.role }, text }, GuidanceSchema)
    void this.load()
    return sent
  }
}
