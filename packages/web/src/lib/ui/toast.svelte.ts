/**
 * Short-lived messages ("Answer sent", "The command failed: …"). `toasts.show(...)` from anywhere;
 * `Toaster.svelte`, mounted once by the shell, renders them in a polite live region.
 */
import type { Tone } from './tone.ts'

export interface ToastAction {
  label: string
  onclick: () => void
}

export interface ToastItem {
  id: number
  message: string
  tone: Tone
  action?: ToastAction
}

export interface ToastOptions {
  tone?: Tone
  /** Milliseconds before it leaves by itself; 0 keeps it until dismissed. Errors stay by default. */
  timeout?: number
  action?: ToastAction
}

class Toasts {
  items = $state<ToastItem[]>([])
  #next = 1
  #timers = new Map<number, ReturnType<typeof setTimeout>>()

  show(message: string, options: ToastOptions = {}): number {
    const tone = options.tone ?? 'ok'
    const id = this.#next++
    const item: ToastItem = { id, message, tone, ...(options.action ? { action: options.action } : {}) }
    this.items = [...this.items.slice(-3), item]
    const timeout = options.timeout ?? (tone === 'bad' ? 0 : 5000)
    if (timeout > 0)
      this.#timers.set(
        id,
        setTimeout(() => this.dismiss(id), timeout),
      )
    return id
  }

  dismiss(id: number): void {
    clearTimeout(this.#timers.get(id))
    this.#timers.delete(id)
    this.items = this.items.filter((item) => item.id !== id)
  }
}

export const toasts = new Toasts()
