<script lang="ts">
  import Badge from '../lib/ui/Badge.svelte'
  import Icon from '../lib/ui/Icon.svelte'
  import IconButton from '../lib/ui/IconButton.svelte'
  import Kbd from '../lib/ui/Kbd.svelte'
  import StatePill from '../lib/ui/StatePill.svelte'
  import { projectHref } from '../router.ts'
  import LinkIndicator from './LinkIndicator.svelte'
  import type { ShellLink, ShellProject } from './model.ts'
  import { theme } from './theme.svelte.ts'

  let {
    project,
    link,
    at,
    onpalette,
  }: { project: ShellProject | null; link: ShellLink; at: string | null; onpalette: () => void } = $props()

  /** The palette's shortcut as this platform writes it. */
  const mod = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl'
</script>

<header class="topbar" class:history={at !== null} data-testid="topbar">
  <a class="brand" href="/" aria-label="Ratchet: all projects">
    <span class="mark"><Icon name="logo" size={20} /></span>
    <span class="brand-word">Ratchet</span>
  </a>

  {#if project}
    <span class="divider" aria-hidden="true"></span>
    <a class="project" href={projectHref(project.id, 'now', at)} data-testid="project-name" title={project.name}>
      <span class="project-name">{project.name}</span>
    </a>
    {#if project.mode === 'observe'}
      <span class="observing" data-testid="observe-tag" title="This interface only reads this project; it runs no command."
        ><span class="observing-icon" aria-hidden="true"><Icon name="eye" size={14} /></span><span
          class="observing-word">observing</span
        ></span
      >
    {/if}
    <span class="run" data-testid="run-state">
      {#if project.run}
        <StatePill
          tone={project.run.tone}
          label={project.run.label}
          detail={project.run.detail}
          pulse={project.run.pulse}
          href={projectHref(project.id, 'now', at)}
        />
      {:else}
        <StatePill tone="mute" label="Reading…" />
      {/if}
    </span>
  {/if}

  <span class="spacer"></span>

  {#if project && project.questionsForYou > 0}
    <a class="for-you" href={`${projectHref(project.id, 'now', at)}#needs-you`} data-testid="for-you-count">
      <Badge tone="warn">{project.questionsForYou}</Badge><span class="for-you-word">for you</span>
    </a>
  {/if}
  <button class="goto" type="button" onclick={onpalette} data-testid="palette-open" aria-keyshortcuts="Control+K Meta+K">
    <Icon name="search" />
    <span class="goto-word">Go to…</span><span class="sr-only goto-name">Go to a screen, project, task or run</span>
    <span class="goto-keys" aria-hidden="true"><Kbd keys={[mod, 'K']} /></span>
  </button>
  <LinkIndicator state={link.state} />
  <IconButton
    icon={theme.value === 'dark' ? 'sun' : 'moon'}
    label={theme.value === 'dark' ? 'Switch to the light theme' : 'Switch to the dark theme'}
    onclick={() => theme.toggle()}
    data-testid="theme-toggle"
  />
</header>

<style>
  .topbar {
    position: sticky;
    top: 0;
    z-index: 20;
    display: flex;
    align-items: center;
    gap: var(--sp-3);
    height: var(--topbar-h);
    padding: 0 var(--sp-3) 0 var(--sp-4);
    background: var(--surface);
    border-bottom: 1px solid var(--border);
  }
  .topbar.history {
    background: var(--history-bg);
    border-bottom-color: var(--history);
  }
  .brand {
    display: inline-flex;
    align-items: center;
    gap: var(--sp-2);
    color: var(--text);
    font-weight: var(--fw-strong);
    font-size: var(--fs-14);
  }
  .mark {
    display: grid;
    place-items: center;
    width: 30px;
    height: 30px;
    background: var(--accent);
    color: var(--on-accent);
    border-radius: var(--radius);
  }
  .brand-word { font-size: var(--fs-16); letter-spacing: -0.025em; }
  .brand:hover {
    text-decoration: none;
    color: var(--accent);
  }
  .divider {
    width: 1px;
    height: 20px;
    background: var(--border);
  }
  .project {
    min-width: 0;
    color: var(--text);
    font-weight: var(--fw-strong);
  }
  .project-name {
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    max-width: 28ch;
  }
  .observing {
    flex: none;
    display: inline-flex;
    align-items: center;
    padding: 1px 8px;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-pill);
    color: var(--text-dim);
    font-size: var(--fs-12);
    white-space: nowrap;
  }
  .observing-icon {
    display: none;
  }
  .run {
    flex: none;
    display: inline-flex;
  }
  .spacer {
    flex: 1;
  }
  .for-you {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    color: var(--text);
    font-size: var(--fs-13);
    white-space: nowrap;
  }
  .goto {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 34px;
    padding: 0 8px;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: transparent;
    color: var(--text-dim);
    font: inherit;
    font-size: var(--fs-13);
    cursor: pointer;
  }
  .goto-keys { margin-left: var(--sp-4); }
  .goto:hover {
    color: var(--text);
    border-color: var(--border-strong);
  }
  .goto-keys {
    font-size: var(--fs-12);
  }
  @media (max-width: 699px) {
    .mark { width: 24px; height: 24px; }
    /* The mode stays on screen as an eye; its word stays for screen readers and on hover. */
    .observing {
      padding: 2px 5px;
    }
    .observing-icon {
      display: inline-flex;
    }
    .observing-word {
      position: absolute;
      width: 1px;
      height: 1px;
      overflow: hidden;
      clip: rect(0 0 0 0);
      white-space: nowrap;
    }
    .goto {
      width: 30px;
      justify-content: center;
      padding: 0;
      border-color: transparent;
    }
    .goto-word,
    .goto-keys {
      display: none;
    }
    .topbar {
      gap: 5px;
      padding: 0 var(--sp-2) 0 var(--sp-3);
    }
    .brand-word,
    .for-you-word,
    .divider {
      display: none;
    }
    .project {
      flex: 0 1 auto;
    }
    .project-name {
      max-width: 100%;
    }
    .run :global(.detail),
    .run :global(.sep) {
      display: none;
    }
  }
</style>
