/**
 * Synthetic Ratchet records for work-map tests and benches: task records shaped like the platformer's
 * (requirements, tries, accepted commits, dependency chains, withdrawn and running tasks), and a writer
 * that lays them out as a state directory our reader can open. Never a real project's `.ratchet/`.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { GraphRequirement, GraphTask } from '../../src/review/graph.ts'

export const GENERATED_AT = '2026-11-18T16:00:00.000Z'

function rng(seed: number) {
  let s = seed >>> 0 || 1
  return () => {
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    return (s >>> 0) / 4294967296
  }
}

const sha = (n: number) => n.toString(16).padStart(40, 'c')
const STATUSES = [
  'merged',
  'merged',
  'merged',
  'accepted',
  'ready',
  'ready',
  'running',
  'blocked',
  'failed',
  'proposed',
  'superseded',
]

export interface GeneratedOptions {
  tasks: number
  requirements?: number
  seed?: number
  /** Share of tasks with no requirement link. */
  unmapped?: number
}

export interface GeneratedProject {
  tasks: GraphTask[]
  discovery: {
    requirements: GraphRequirement[]
    elements: { id: string; title: string; required: boolean; requirements: string[] }[]
  }
}

export function generatedProject(options: GeneratedOptions): GeneratedProject {
  const random = rng(options.seed ?? 7)
  const requirementCount = options.requirements ?? 20
  const requirements = Array.from({ length: requirementCount }, (_, i) => ({
    id: `R${String(i + 1).padStart(2, '0')}`,
    source: `Requirement ${i + 1}: the player can do one more thing`,
    disposition: 'required',
    acceptance: [`R${String(i + 1).padStart(2, '0')}-01: something observable`],
  }))
  const tasks: GraphTask[] = []
  let commit = 1
  for (let i = 0; i < options.tasks; i++) {
    const id = `T${String(i + 1).padStart(4, '0')}`
    const status = STATUSES[Math.floor(random() * STATUSES.length)] as string
    const tries = status === 'proposed' ? 0 : 1 + Math.floor(random() * 3)
    const attempts = Array.from({ length: tries }, (_, k) => ({
      n: k + 1,
      outcome: k === tries - 1 && (status === 'merged' || status === 'accepted') ? 'accepted' : 'verify-fail',
      commit: sha(commit++),
      startedAt: GENERATED_AT,
      endedAt: GENERATED_AT,
      runner: 'local',
    }))
    const last = attempts[attempts.length - 1]
    const deps =
      i > 0 && random() < 0.7 ? [`T${String(Math.max(1, i - Math.floor(random() * 4))).padStart(4, '0')}`] : []
    const linked = random() >= (options.unmapped ?? 0.4)
    tasks.push({
      id,
      title: `Task number ${i + 1} with a title long enough to wrap onto a second line`,
      status,
      statusReason: status,
      priority: 100,
      element: 'game',
      requirements: linked ? [requirements[Math.floor(random() * requirementCount)]?.id as string] : [],
      deps,
      flags: [],
      attempts: status === 'running' ? attempts.slice(0, -1) : attempts,
      lease: status === 'running' ? { attempt: tries, startedAt: GENERATED_AT } : null,
      accepted:
        (status === 'merged' || status === 'accepted') && last
          ? { commit: last.commit, at: GENERATED_AT, receipt: `evidence/${id}/${last.n}/gate.json` }
          : null,
      createdAt: `2026-11-17T${String(10 + Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:00.000Z`,
      updatedAt: GENERATED_AT,
    })
  }
  return {
    tasks,
    discovery: {
      requirements,
      elements: [{ id: 'game', title: 'Game', required: true, requirements: requirements.map((r) => r.id) }],
    },
  }
}

/** Write a generated project as a state directory (tasks, discovery, state, an empty journal). */
export function writeStateDir(stateDir: string, project: GeneratedProject): void {
  mkdirSync(join(stateDir, 'tasks'), { recursive: true })
  mkdirSync(join(stateDir, 'journal'), { recursive: true })
  for (const task of project.tasks) writeFileSync(join(stateDir, 'tasks', `${task.id}.json`), JSON.stringify(task))
  writeFileSync(
    join(stateDir, 'discovery.json'),
    JSON.stringify({ version: 1, brief: 'b', questions: [], history: [], reviews: {}, approved: project.discovery }),
  )
  writeFileSync(join(stateDir, 'state.json'), JSON.stringify({ version: 1, integration: null }))
  writeFileSync(join(stateDir, 'journal', 'journal.jsonl'), '')
}
