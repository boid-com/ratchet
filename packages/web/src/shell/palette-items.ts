/**
 * What the shell's command palette offers (UX §8, UX-3): the screens, every project, the tasks and recent
 * agent runs of the open project and then of every other project, and a few actions. Pure: the palette
 * component gathers the inputs.
 */
import { type AgentRun, RUN_ROLE_WORDS, RUN_STATUS_WORDS, TASK_STATUS_WORDS, type TaskStatus } from '@ratchet-ui/shared'
import type { PaletteItem } from '../lib/ui/palette.ts'
import { projectHref, type Section } from '../router.ts'

/** The project screens, their names, and the `g` shortcut of those UX §8 gives one. */
export const SCREENS: readonly { section: Section; label: string; key?: string }[] = [
  { section: 'now', label: 'Now', key: 'n' },
  { section: 'work', label: 'Work', key: 'w' },
  { section: 'agents', label: 'Agents', key: 'a' },
  { section: 'review', label: 'Review', key: 'r' },
  { section: 'steer', label: 'Steer', key: 's' },
  { section: 'activity', label: 'Activity' },
  { section: 'settings', label: 'Settings' },
]

export interface PaletteTask {
  readonly id: string
  readonly title: string
  readonly status: string
}

export interface PaletteInput {
  readonly projects: readonly { id: string; name: string; repo: string }[]
  /** The open project, if any. */
  readonly current: { id: string; name: string } | null
  readonly tasks: readonly PaletteTask[]
  readonly runs: readonly AgentRun[]
  /** The other projects' tasks and runs, listed after the open project's (UX-3: any task or run). */
  readonly elsewhere?: readonly {
    project: { id: string; name: string }
    tasks: readonly PaletteTask[]
    runs: readonly AgentRun[]
  }[]
  readonly theme: 'light' | 'dark'
  readonly toggleTheme: () => void
}

/** Tasks in the order someone looking for one most likely wants: in work, then waiting, then finished. */
const TASK_RANK: Readonly<Record<string, number>> = {
  running: 0,
  gated: 0,
  ready: 1,
  blocked: 2,
  proposed: 3,
  failed: 3,
}
const taskRank = (status: string) => TASK_RANK[status] ?? 4

const statusWords = (status: string) => TASK_STATUS_WORDS[status as TaskStatus] ?? status

function runLabel(run: AgentRun): string {
  const role = RUN_ROLE_WORDS[run.role] ?? run.role
  const task = run.taskId === null ? '' : ` · ${run.taskId}${run.attempt === null ? '' : `, try ${run.attempt}`}`
  return `${role.charAt(0).toUpperCase()}${role.slice(1)}${task}`
}

export function paletteItems(input: PaletteInput): PaletteItem[] {
  const items: PaletteItem[] = [
    {
      id: 'action:theme',
      group: 'Actions',
      label: input.theme === 'dark' ? 'Switch to the light theme' : 'Switch to the dark theme',
      keywords: 'theme light dark colours',
      run: input.toggleTheme,
    },
    { id: 'screen:projects', group: 'Screens', label: 'All projects', keywords: 'projects list home', href: '/' },
    {
      id: 'screen:new',
      group: 'Screens',
      label: 'New project',
      keywords: 'create set up wizard',
      href: '/projects/new',
    },
  ]
  const { current } = input
  if (current !== null) {
    for (const screen of SCREENS) {
      items.push({
        id: `screen:${screen.section}`,
        group: 'Screens',
        label: screen.label,
        keywords: current.name,
        href: projectHref(current.id, screen.section),
        ...(screen.key === undefined ? {} : { keys: ['g', screen.key] }),
      })
    }
  }
  for (const project of input.projects) {
    items.push({
      id: `project:${project.id}`,
      group: 'Projects',
      label: project.name,
      detail: project.repo,
      keywords: project.id,
      href: projectHref(project.id, 'now'),
    })
  }
  if (current !== null) items.push(...workItems(current, input.tasks, input.runs, null))
  for (const other of input.elsewhere ?? []) {
    if (other.project.id === current?.id) continue
    items.push(...workItems(other.project, other.tasks, other.runs, other.project.name))
  }
  return items
}

/**
 * One project's tasks and runs. `named`: the project's name when it is not the open one; it goes in the
 * detail and the keywords, and the ids are made unique across projects.
 */
function workItems(
  project: { id: string; name: string },
  tasks: readonly PaletteTask[],
  runs: readonly AgentRun[],
  named: string | null,
): PaletteItem[] {
  const prefix = named === null ? '' : `${project.id}:`
  const where = named === null ? [] : [named]
  const items: PaletteItem[] = []
  for (const task of [...tasks].sort((a, b) => taskRank(a.status) - taskRank(b.status))) {
    items.push({
      id: `task:${prefix}${task.id}`,
      group: 'Tasks',
      label: task.title || task.id,
      detail: [task.id, statusWords(task.status), ...where].join(' · '),
      keywords: [task.id, ...where].join(' '),
      href: projectHref(project.id, `tasks/${encodeURIComponent(task.id)}`),
    })
  }
  for (const run of runs) {
    items.push({
      id: `run:${prefix}${run.id}`,
      group: 'Runs',
      label: runLabel(run),
      // GDN-5: a guided run says so wherever runs are listed.
      detail: [RUN_STATUS_WORDS[run.status] ?? run.status, run.steered ? 'guided' : null, run.purpose, ...where]
        .filter(Boolean)
        .join(' · '),
      keywords: [
        run.id,
        run.taskId ?? '',
        run.runner ?? '',
        run.model ?? '',
        run.steered ? 'guided' : '',
        ...where,
      ].join(' '),
      href: projectHref(project.id, `runs/${encodeURIComponent(run.id)}`),
    })
  }
  return items
}
