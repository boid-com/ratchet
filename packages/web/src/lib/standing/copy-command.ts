import { toasts } from '../ui/toast.svelte.ts'

/** A remedy can be copied for a terminal, never executed from the clipboard action. */
export async function copyCommand(command: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(command)
    toasts.show('Copied the command')
  } catch {
    toasts.show('The browser did not allow copying here', { tone: 'warn' })
  }
}
