import { TASK_HELD_WORDS, type TaskHeld } from '@ratchet-ui/shared'

/** RS-4: why a task is held (S5, S6), as a sentence for a panel, a tooltip or a screen reader. */
export function heldSentence(reason: TaskHeld['reason']): string {
  const words = TASK_HELD_WORDS[reason]
  return words.charAt(0).toUpperCase() + words.slice(1)
}
