<script lang="ts">
  import type { TaskSummary } from '@ratchet-ui/shared'
  import TaskFormDialog from '../work/board/TaskFormDialog.svelte'
  import { useReview } from '../work/review.svelte.ts'

  /**
   * The board's edit form for one task, opened from its Task page (FU2 item 4). The form checks the task's links
   * against the approved plan, so the plan is read while the form is open, and only then.
   */
  let {
    open = $bindable(false),
    projectId,
    taskId,
    tasks,
    forbidden,
  }: {
    open: boolean
    projectId: string
    taskId: string
    tasks: readonly TaskSummary[]
    /** Paths an agent must never see (the repository, the state directory). */
    forbidden: readonly string[]
  } = $props()

  const review = useReview(() => projectId || null)
  const nodes = $derived(review.current?.data?.graph?.nodes ?? [])
  const context = $derived({
    deps: new Map(tasks.map((t) => [t.id, t.deps])),
    requirements: new Set(nodes.flatMap((n) => (n.kind === 'requirement' ? [n.requirementId] : []))),
    elements: new Set(nodes.flatMap((n) => (n.kind === 'element' ? [n.elementId] : []))),
    forbidden,
  })
</script>

<TaskFormDialog bind:open project={projectId} mode="edit" {taskId} {context} />
