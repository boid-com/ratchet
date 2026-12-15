<script lang="ts">
  import type { Snippet } from 'svelte'
  import { clock } from '../lib/format/clock.svelte.ts'
  import { momentWords } from '../lib/format/moment.ts'
  import { formatAbsolute, formatDuration, formatWhen, timeOf } from '../lib/format/time.ts'
  import { nav } from '../lib/nav/location.svelte.ts'
  import Banner from '../lib/ui/Banner.svelte'
  import Toaster from '../lib/ui/Toaster.svelte'
  import { projectHref, type Section } from '../router.ts'
  import DetailPanel from './DetailPanel.svelte'
  import type { ShellLink, ShellProject } from './model.ts'
  import ProjectNav from './ProjectNav.svelte'
  import ShellPalette from './ShellPalette.svelte'
  import { ShortcutReader } from './shortcuts.ts'
  import TopBar from './TopBar.svelte'

  /** The frame of every page (UX §2): top bar, project navigation, main view, optional detail panel. */
  let {
    project,
    link,
    section,
    at,
    gap = null,
    returnHref,
    children,
  }: {
    project: ShellProject | null
    link: ShellLink
    section: Section | undefined
    /** The history moment being shown, or null for the present. */
    at: string | null
    /** When `at` falls where the server was not running: the last moment it saw and when it watched again. */
    gap?: { lastSeen: number; resumed: number } | null
    /** The current page without `?at=`: where "Return to now" goes. */
    returnHref: string
    children: Snippet
  } = $props()

  const atMs = $derived(timeOf(at))
  const staleAge = $derived(link.staleSince === null ? 0 : Math.max(0, clock.present - link.staleSince))

  let paletteOpen = $state(false)
  const shortcuts = new ShortcutReader()

  /** The page-wide shortcuts (UX §8); dialogs and fields keep their own keys. */
  function onkeydown(event: KeyboardEvent): void {
    const shortcut = shortcuts.read(event, Date.now())
    if (shortcut === null) return
    if (shortcut.kind === 'palette') {
      event.preventDefault()
      paletteOpen = !paletteOpen
    } else if (shortcut.kind === 'go') {
      if (shortcut.to === 'projects') nav.navigate('/')
      else if (project) nav.navigate(projectHref(project.id, shortcut.to, at))
      else return
      event.preventDefault()
    } else {
      event.preventDefault()
      const search = document.querySelector<HTMLElement>('main [data-search], main input[type="search"]')
      if (search) search.focus()
      else paletteOpen = true
    }
  }
</script>

<svelte:window {onkeydown} />

<a class="skip" href="#main">Skip to the main content</a>
<div class="app" class:with-nav={project !== null}>
  <TopBar {project} {link} {at} onpalette={() => (paletteOpen = true)} />
  {#if link.state === 'offline'}
    <Banner tone="warn" icon="refresh" testid="stale-banner">
      Reconnecting… {#if link.staleSince !== null}showing the state as of {staleAge < 10_000
          ? 'a moment ago'
          : `${formatDuration(staleAge, { seconds: true })} ago`}.{:else}nothing has been received yet.{/if}
    </Banner>
  {:else if link.state === 'signed-out'}
    <Banner tone="bad" testid="signed-out-banner">
      Your session has ended. Sign in again to see the live state; the page shows what it last saw.
      {#snippet actions()}<a class="return" href="/login" data-native="">Sign in</a>{/snippet}
    </Banner>
  {:else if link.state === 'incompatible'}
    <Banner tone="bad" testid="reload-banner">
      The server was updated and speaks a newer version of the protocol. Reload the page to continue.
      {#snippet actions()}<button class="reload" type="button" onclick={() => location.reload()}>Reload</button
        >{/snippet}
    </Banner>
  {/if}
  {#if at !== null}
    <Banner tone="warn" icon="clock" testid="history-banner">
      Showing the project as it was {#if atMs === null}at {at}{:else}<time
          datetime={new Date(atMs).toISOString()}
          title={formatAbsolute(atMs)}>{momentWords(atMs, clock.present)}</time
        >{/if}.
      {#if gap}<span data-testid="history-gap-note"
          >This server was not running then: no record between
          <time title={formatAbsolute(gap.lastSeen)}>{formatWhen(gap.lastSeen, clock.present)}</time>
          and <time title={formatAbsolute(gap.resumed)}>{formatWhen(gap.resumed, clock.present)}</time>;
          the page shows the last state it saw.</span
        >{/if}
      {#snippet actions()}
        {#if project && section !== 'activity'}<a
            class="return"
            href={projectHref(project.id, 'activity', at)}
            data-testid="history-change-moment">Change the moment</a
          >{/if}
        <a class="return" href={returnHref}>Return to now</a>
      {/snippet}
    </Banner>
  {/if}
  <div class="body">
    {#if project}<ProjectNav {project} {section} {at} />{/if}
    <main id="main" tabindex="-1">{@render children()}</main>
    <DetailPanel />
  </div>
</div>
<Toaster />
{#if paletteOpen}<ShellPalette bind:open={paletteOpen} projectId={project?.id ?? null} />{/if}

<style>
  .skip {
    position: absolute;
    left: var(--sp-2);
    top: -48px;
    z-index: 50;
    padding: var(--sp-2) var(--sp-3);
    background: var(--accent);
    color: var(--on-accent);
    border-radius: var(--radius);
  }
  .skip:focus {
    top: var(--sp-2);
  }
  .app {
    min-height: 100%;
    display: flex;
    flex-direction: column;
  }
  .body {
    flex: 1;
    display: flex;
    align-items: stretch;
    min-height: 0;
  }
  main {
    flex: 1;
    min-width: 0;
    outline: none;
  }
  .reload,
  .return {
    padding: 2px 10px;
    border: 1px solid currentColor;
    border-radius: var(--radius);
    background: transparent;
    color: inherit;
    font: inherit;
    font-weight: var(--fw-strong);
    cursor: pointer;
    white-space: nowrap;
  }
  .return:hover {
    text-decoration: none;
  }
  @media (max-width: 699px) {
    .with-nav main {
      padding-bottom: var(--bottombar-h);
    }
  }
</style>
