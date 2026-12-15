/**
 * Light or dark (UX §1: dark by default). The choice is kept in this browser; `index.html` applies it
 * before the first paint so the page never flashes the other theme.
 */
export type ThemeName = 'dark' | 'light'

export const THEME_KEY = 'ratchet-ui.theme'

function stored(): ThemeName {
  try {
    return localStorage.getItem(THEME_KEY) === 'light' ? 'light' : 'dark'
  } catch {
    return 'dark'
  }
}

class Theme {
  value = $state<ThemeName>(stored())

  set(next: ThemeName): void {
    this.value = next
    document.documentElement.dataset.theme = next
    try {
      localStorage.setItem(THEME_KEY, next)
    } catch {
      // Private mode or storage blocked: the choice lasts for this page only.
    }
  }

  toggle(): void {
    this.set(this.value === 'dark' ? 'light' : 'dark')
  }
}

export const theme = new Theme()
