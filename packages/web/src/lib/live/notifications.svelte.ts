/**
 * Browser notifications for alerts (PRODUCT NOW-11, RULINGS 25): raised by this tab from the alerts the
 * server derives. By default only the "for you" lane notifies; technical issues only when the person turns
 * them on. Each alert id notifies once per browser, across reloads; alerts already present when a project
 * is first opened in this browser are taken as seen.
 */
import { ALERT_WORDS, type Alert } from '@ratchet-ui/shared'

const SEEN_KEY = (projectId: string) => `ratchet-ui.alerts-seen.${projectId}`
const TECHNICAL_KEY = 'ratchet-ui.notify-technical'
const SEEN_LIMIT = 500

export type Permission = NotificationPermission | 'unsupported'

function read(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

function write(key: string, value: string): void {
  try {
    localStorage.setItem(key, value)
  } catch {
    // Storage blocked: this tab still notifies once per alert while it is open.
  }
}

function currentPermission(): Permission {
  return typeof Notification === 'undefined' ? 'unsupported' : Notification.permission
}

export interface NotifyTarget {
  projectId: string
  projectName: string
  /** Where a click on the notification goes. */
  href: string
}

export class Notifier {
  permission = $state<Permission>(currentPermission())
  technical = $state(read(TECHNICAL_KEY) === 'yes')
  #seen = new Map<string, Set<string>>()

  #seenOf(projectId: string): { set: Set<string>; fresh: boolean } {
    let set = this.#seen.get(projectId)
    if (set) return { set, fresh: false }
    const stored = read(SEEN_KEY(projectId))
    set = new Set(stored ? (JSON.parse(stored) as string[]) : [])
    this.#seen.set(projectId, set)
    return { set, fresh: stored === null }
  }

  async request(): Promise<Permission> {
    if (typeof Notification === 'undefined') return 'unsupported'
    this.permission = await Notification.requestPermission()
    return this.permission
  }

  setTechnical(on: boolean): void {
    this.technical = on
    write(TECHNICAL_KEY, on ? 'yes' : 'no')
  }

  /** Notify for every alert not seen before, in the lanes the person wants. Returns the alerts notified. */
  observe(target: NotifyTarget, alerts: Alert[]): Alert[] {
    const { set, fresh } = this.#seenOf(target.projectId)
    const fired: Alert[] = []
    for (const alert of alerts) {
      if (set.has(alert.id)) continue
      set.add(alert.id)
      if (fresh) continue
      if (alert.lane === 'operator' && !this.technical) continue
      if (this.permission !== 'granted') continue
      fired.push(alert)
      this.#show(target, alert)
    }
    write(SEEN_KEY(target.projectId), JSON.stringify([...set].slice(-SEEN_LIMIT)))
    return fired
  }

  #show(target: NotifyTarget, alert: Alert): void {
    try {
      const notification = new Notification(`${target.projectName}: ${ALERT_WORDS[alert.kind]}`, {
        tag: `${target.projectId}:${alert.id}`,
        ...(alert.detail ? { body: alert.detail } : {}),
      })
      notification.onclick = () => {
        window.focus()
        window.location.assign(target.href)
        notification.close()
      }
    } catch {
      // Some browsers allow notifications only from a service worker; the in-page alert still shows.
    }
  }
}

export const notifier = new Notifier()
