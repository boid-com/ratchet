import { flushSync } from 'svelte'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Location } from '../../src/lib/nav/location.svelte.ts'

let location: Location
let stop: () => void

beforeEach(() => {
  window.history.replaceState(null, '', '/')
  location = new Location()
  stop = location.start()
})
afterEach(() => {
  stop()
  document.body.innerHTML = ''
})

/** Click a link; report whether the location took it, then stop happy-dom from navigating for real. */
function click(anchor: HTMLAnchorElement, init: MouseEventInit = {}): { defaultPrevented: boolean } {
  let taken = false
  const after = (event: Event) => {
    taken = event.defaultPrevented
    event.preventDefault()
  }
  document.addEventListener('click', after, { once: true })
  anchor.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...init }))
  return { defaultPrevented: taken }
}

function link(href: string, attrs: Record<string, string> = {}): HTMLAnchorElement {
  const a = document.createElement('a')
  a.href = href
  for (const [k, v] of Object.entries(attrs)) a.setAttribute(k, v)
  a.textContent = 'go'
  document.body.append(a)
  return a
}

describe('Location', () => {
  it('navigate() pushes history and updates path and query', () => {
    const before = window.history.length
    location.navigate('/p/x/now?at=2026-11-18T10:00:00Z')
    flushSync()
    expect(location.pathname).toBe('/p/x/now')
    expect(location.at).toBe('2026-11-18T10:00:00Z')
    expect(window.location.pathname).toBe('/p/x/now')
    expect(window.history.length).toBe(before + 1)
  })

  it('replace changes the address without a new history entry', () => {
    const before = window.history.length
    location.navigate('/p/x/now', { replace: true })
    expect(window.history.length).toBe(before)
    expect(window.location.pathname).toBe('/p/x/now')
  })

  it('a plain same-origin link navigates in the page', () => {
    const event = click(link('/p/x/work'))
    expect(event.defaultPrevented).toBe(true)
    expect(location.pathname).toBe('/p/x/work')
  })

  it('leaves modified clicks, new-tab links, downloads, API links and other origins to the browser', () => {
    expect(click(link('/p/x/work'), { ctrlKey: true }).defaultPrevented).toBe(false)
    expect(click(link('/p/x/work', { target: '_blank' })).defaultPrevented).toBe(false)
    expect(click(link('/p/x/file', { download: '' })).defaultPrevented).toBe(false)
    expect(click(link('/api/projects')).defaultPrevented).toBe(false)
    expect(click(link('https://example.org/elsewhere')).defaultPrevented).toBe(false)
    expect(location.pathname).toBe('/')
  })

  it('ruling 33: what reads the moment runs again only when the moment changes, not on any change of the query', () => {
    location.navigate('/p/x/tasks/T1?try=1')
    const seen: (string | null)[] = []
    const stopEffect = $effect.root(() => {
      $effect(() => {
        seen.push(location.at)
      })
    })
    flushSync()
    location.navigate('/p/x/tasks/T1?try=2', { replace: true })
    location.navigate('/p/x/tasks/T1?try=2&tab=change')
    flushSync()
    expect(seen).toEqual([null])
    location.navigate('/p/x/tasks/T1?try=2&at=2026-11-18T10:00:00Z')
    flushSync()
    expect(seen).toEqual([null, '2026-11-18T10:00:00Z'])
    stopEffect()
  })

  it('ruling 33: a change of the query leaves the window where it is; a different page starts at the top', () => {
    location.navigate('/p/x/tasks/T1')
    window.scrollTo(0, 640)
    location.navigate('/p/x/tasks/T1?try=1')
    location.navigate('/p/x/tasks/T1?try=2', { replace: true })
    expect(window.scrollY).toBe(640)
    location.navigate('/p/x/work')
    expect(window.scrollY).toBe(0)
  })

  it('ruling 33: a choice inside the page keeps the document tall enough for the window to stay, until another page', () => {
    location.navigate('/p/x/steer?tab=notes')
    window.scrollTo(0, 120)
    location.navigate('/p/x/steer?tab=directives', { replace: true })
    expect(document.documentElement.style.minHeight).toBe(`${120 + window.innerHeight}px`)
    location.navigate('/p/x/now')
    expect(document.documentElement.style.minHeight).toBe('')
  })

  it('ruling 33: a choice that lives in the path (a version) keeps the window when the app calls it the same page', () => {
    location.samePage = (from, to) => from.startsWith('/p/x/review') && to.startsWith('/p/x/review')
    location.navigate('/p/x/review/abc')
    window.scrollTo(0, 264)
    location.navigate('/p/x/review/def')
    expect(window.scrollY).toBe(264)
    location.navigate('/p/x/now')
    expect(window.scrollY).toBe(0)
  })

  it('ruling 33: Back returns to where the window stood on that entry, once the page has drawn', async () => {
    location.navigate('/p/x/tasks/T1?try=1')
    window.scrollTo(0, 640)
    window.dispatchEvent(new Event('scroll'))
    const left = window.history.state
    location.navigate('/p/x/agents')
    expect(window.scrollY).toBe(0)
    // Back (happy-dom does not traverse history): the browser restores the entry's address and state.
    window.history.replaceState(left, '', '/p/x/tasks/T1?try=1')
    window.dispatchEvent(new PopStateEvent('popstate', { state: left }))
    expect(location.pathname).toBe('/p/x/tasks/T1')
    await new Promise((done) => requestAnimationFrame(done))
    await new Promise((done) => requestAnimationFrame(done))
    expect(window.scrollY).toBe(640)
  })

  /** Back to an entry the window left at 640, as `returns to where the window stood` does. */
  async function backTo640(): Promise<void> {
    location.navigate('/p/x/tasks/T1?try=1')
    window.scrollTo(0, 640)
    window.dispatchEvent(new Event('scroll'))
    const left = window.history.state
    location.navigate('/p/x/now')
    window.history.replaceState(left, '', '/p/x/tasks/T1?try=1')
    window.dispatchEvent(new PopStateEvent('popstate', { state: left }))
    await frames(2)
    expect(window.scrollY).toBe(640)
  }
  const frames = async (n: number) => {
    for (let i = 0; i < n; i++) await new Promise((done) => requestAnimationFrame(done))
  }

  it('ruling 33: Back holds the place while the page fills in: a part read late above it does not move the window', async () => {
    await backTo640()
    // The task's actions arrive above the place; the browser's scroll anchoring follows them down 31 px.
    window.scrollTo(0, 671)
    await frames(2)
    expect(window.scrollY).toBe(640)
  })

  it('ruling 33: a place left while a choice held the page taller is reachable again on return', async () => {
    location.navigate('/p/x/tasks/T1?try=4')
    window.scrollTo(0, 519)
    window.dispatchEvent(new Event('scroll'))
    // A shorter try chosen down the page: the page is held at its height.
    location.navigate('/p/x/tasks/T1?try=2', { replace: true })
    const held = `${519 + window.innerHeight}px`
    expect(document.documentElement.style.minHeight).toBe(held)
    const left = window.history.state
    location.navigate('/p/x/now')
    expect(document.documentElement.style.minHeight).toBe('')
    window.history.replaceState(left, '', '/p/x/tasks/T1?try=2')
    window.dispatchEvent(new PopStateEvent('popstate', { state: left }))
    expect(document.documentElement.style.minHeight).toBe(held)
    await frames(2)
    expect(window.scrollY).toBe(519)
  })

  it('ruling 33: the owner scrolling, clicking or typing ends the hold at once', async () => {
    await backTo640()
    window.dispatchEvent(new WheelEvent('wheel'))
    window.scrollTo(0, 900)
    await frames(2)
    expect(window.scrollY).toBe(900)
  })

  it("leaves the browser's own entries (an in-page #section link) to the browser", async () => {
    location.navigate('/p/x/now')
    window.scrollTo(0, 300)
    window.history.pushState(null, '', '/p/x/now#needs-you')
    window.dispatchEvent(new PopStateEvent('popstate', { state: null }))
    await new Promise((done) => requestAnimationFrame(done))
    expect(window.scrollY).toBe(300)
  })

  it('follows back and forward', () => {
    location.navigate('/p/x/now')
    location.navigate('/p/x/work')
    window.history.replaceState(null, '', '/p/x/now')
    window.dispatchEvent(new PopStateEvent('popstate'))
    expect(location.pathname).toBe('/p/x/now')
  })
})
