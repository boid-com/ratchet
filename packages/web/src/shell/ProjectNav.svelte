<script lang="ts">
  import { MediaQuery } from 'svelte/reactivity'
  import Badge from '../lib/ui/Badge.svelte'
  import Icon from '../lib/ui/Icon.svelte'
  import type { IconName } from '../lib/ui/icons.ts'
  import { projectHref, type Section } from '../router.ts'
  import type { ShellProject } from './model.ts'

  let { project, section, at }: { project: ShellProject; section: Section | undefined; at: string | null } = $props()

  type Item = { id: Section; label: string; icon: IconName }
  const narrow = new MediaQuery('max-width: 699px', false)
  const toolsId = $props.id()
  let menu: HTMLUListElement
  const primary: Item[] = [
    { id: 'now', label: 'Now', icon: 'now' },
    { id: 'work', label: 'Work', icon: 'work' },
    { id: 'review', label: 'Review', icon: 'review' },
    { id: 'steer', label: 'Steer', icon: 'steer' },
  ]
  const tools: Item[] = [
    { id: 'agents', label: 'Agents', icon: 'agents' },
    { id: 'activity', label: 'Activity', icon: 'activity' },
    { id: 'settings', label: 'Settings', icon: 'settings' },
  ]

  const currentTool = $derived(tools.find((item) => item.id === section))

  function badgeOf(id: Section): { count: number; label: string } | null {
    if (id === 'now' && project.questionsForYou > 0)
      return { count: project.questionsForYou, label: `${project.questionsForYou} for you` }
    if (id === 'activity' && project.commandsWaiting > 0)
      return { count: project.commandsWaiting, label: `${project.commandsWaiting} commands waiting` }
    return null
  }
</script>


{#snippet links(items: Item[])}
  {#each items as item (item.id)}
    {@const badge = badgeOf(item.id)}
    <li>
      <a
        href={projectHref(project.id, item.id, at)}
        aria-current={section === item.id ? 'page' : undefined}
        data-testid={`nav-${item.id}`}
        title={item.label}
        onclick={() => { if (narrow.current) menu?.hidePopover?.() }}
      >
        <Icon name={item.icon} size={18} />
        <span class="label">{item.label}</span>
        {#if badge}<span class="badge"><Badge tone={item.id === 'now' ? 'warn' : 'neutral'} label={badge.label}
              >{badge.count}</Badge></span>{/if}
      </a>
    </li>
  {/each}
{/snippet}

<nav class="nav" aria-label="Project" data-testid="project-nav">
  <ul class="primary">
    {@render links(primary)}
    {#if narrow.current}
      <li>
        <button type="button" popovertarget={toolsId} aria-label="More project tools" class:active={currentTool !== undefined} data-testid="nav-more">
          <Icon name={currentTool?.icon ?? 'more'} size={18} />
          <span>{currentTool?.label ?? 'More'}</span>
        </button>
      </li>
    {/if}
  </ul>
  <ul class="tools" id={toolsId} popover={narrow.current ? 'auto' : undefined} bind:this={menu} aria-label="Project tools">
    {@render links(tools)}
  </ul>
</nav>

<style>
  .nav {
    position: sticky;
    top: var(--topbar-h);
    align-self: start;
    width: var(--nav-w);
    height: calc(100dvh - var(--topbar-h));
    padding: var(--sp-6) var(--sp-3);
    border-right: 1px solid var(--border);
    background: var(--surface);
    overflow-y: auto;
  }
  ul {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .tools {
    margin-top: var(--sp-4);
    border-top: 1px solid var(--border);
    padding-top: var(--sp-4);
  }
  li + li { margin-top: var(--sp-1); }
  a, button {
    position: relative;
    display: flex;
    align-items: center;
    gap: var(--sp-3);
    height: 40px;
    padding: 0 var(--sp-3);
    border-radius: var(--radius);
    color: var(--text-dim);
    font: inherit;
    font-weight: var(--fw-strong);
    font-size: var(--fs-14);
    transition: background var(--dur-fast) var(--ease);
  }
  a:hover, button:hover {
    background: var(--surface-2);
    color: var(--text);
    text-decoration: none;
  }
  a[aria-current='page'], button.active {
    background: var(--run-bg);
    color: var(--run);
  }
  .badge { margin-left: auto; }
  @media (min-width: 700px) and (max-width: 1099px) {
    .nav {
      width: var(--nav-w-collapsed);
      padding: var(--sp-4) 6px;
    }
    a { justify-content: center; padding: 0; }
    .label {
      position: absolute;
      width: 1px;
      height: 1px;
      overflow: hidden;
      clip: rect(0 0 0 0);
    }
    .badge {
      position: absolute;
      top: 0;
      right: 0;
      transform: scale(0.85);
    }
  }
  @media (max-width: 699px) {
    .nav {
      position: fixed;
      inset: auto 0 0 0;
      z-index: 20;
      width: 100%;
      height: var(--bottombar-h);
      padding: var(--sp-1) var(--sp-1) calc(var(--sp-1) + env(safe-area-inset-bottom));
      border-right: 0;
      border-top: 1px solid var(--border);
      overflow: visible;
    }
    .primary { display: flex; height: 100%; }
    .primary li { flex: 1; min-width: 0; margin: 0; }
    .primary a, button {
      justify-content: center;
      flex-direction: column;
      gap: 3px;
      height: 100%;
      width: 100%;
      font-size: var(--fs-12);
      padding: 0;
    }
    button {
      cursor: pointer;
      border: none;
      background: transparent;
    }
    .primary .badge {
      position: absolute;
      top: 0;
      right: calc(50% - 25px);
      transform: scale(0.85);
    }
    .tools {
      position: fixed;
      inset: auto var(--sp-2) calc(var(--bottombar-h) + var(--sp-2)) auto;
      margin: 0;
      padding: var(--sp-2);
      width: min(220px, 90vw);
      background: var(--surface);
      color: var(--text);
      border: 0;
      border-radius: var(--panel-radius);
      box-shadow: var(--shadow);
    }
    .tools a { height: 44px; }
  }
</style>
