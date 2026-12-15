<script lang="ts">
  import AgentText from '../../lib/ui/AgentText.svelte'
  import Badge from '../../lib/ui/Badge.svelte'
  import Banner from '../../lib/ui/Banner.svelte'
  import Button from '../../lib/ui/Button.svelte'
  import CodeBlock from '../../lib/ui/CodeBlock.svelte'
  import ConfirmDialog from '../../lib/ui/ConfirmDialog.svelte'
  import Dialog from '../../lib/ui/Dialog.svelte'
  import DiffView from '../../lib/ui/DiffView.svelte'
  import Duration from '../../lib/ui/Duration.svelte'
  import EmptyState from '../../lib/ui/EmptyState.svelte'
  import ErrorState from '../../lib/ui/ErrorState.svelte'
  import Icon from '../../lib/ui/Icon.svelte'
  import IconButton from '../../lib/ui/IconButton.svelte'
  import { ICONS, type IconName } from '../../lib/ui/icons.ts'
  import Kbd from '../../lib/ui/Kbd.svelte'
  import Menu from '../../lib/ui/Menu.svelte'
  import Meter from '../../lib/ui/Meter.svelte'
  import Panel from '../../lib/ui/Panel.svelte'
  import RelativeTime from '../../lib/ui/RelativeTime.svelte'
  import Skeleton from '../../lib/ui/Skeleton.svelte'
  import StatePill from '../../lib/ui/StatePill.svelte'
  import Table from '../../lib/ui/Table.svelte'
  import Tabs from '../../lib/ui/Tabs.svelte'
  import Tooltip from '../../lib/ui/Tooltip.svelte'
  import { toasts } from '../../lib/ui/toast.svelte.ts'
  import { TONES } from '../../lib/ui/tone.ts'
  import type { Column, Sort } from '../../lib/ui/types.ts'
  import VirtualList from '../../lib/ui/VirtualList.svelte'
  import type { ViewProps } from '../../router.ts'

  /** The kit gallery (UX §4): every primitive in every state, for people and for the visual test. */
  let _props: ViewProps = $props()

  const started = Date.now() - 14 * 60_000 - 5_000
  const toneWords = { ok: 'Accepted', run: 'Running', wait: 'Ready', warn: 'Held', bad: 'Failed', mute: 'Withdrawn' }
  const iconNames = Object.keys(ICONS) as IconName[]
  let collapsed = $state(true)
  let tab = $state('you')
  let dialogOpen = $state(false)
  let confirmOpen = $state(false)

  interface TaskRow {
    id: string
    title: string
    state: string
    tries: number
  }
  const taskRows: TaskRow[] = [
    { id: 'T0061', title: 'First playable Jungle greybox', state: 'Done', tries: 1 },
    { id: 'T0022', title: 'Route every input through one router', state: 'Done', tries: 12 },
    { id: 'T0055', title: 'Recover a save written by an older version', state: 'Withdrawn', tries: 6 },
    { id: 'T0072', title: 'Teach moving-log crossings', state: 'Running', tries: 1 },
  ]
  const taskColumns: Column<TaskRow>[] = [
    { id: 'id', label: 'Task', value: (r) => r.id, width: '6rem' },
    { id: 'title', label: 'Title', value: (r) => r.title },
    { id: 'state', label: 'State', hideBelow: 700 },
    { id: 'tries', label: 'Tries', value: (r) => r.tries, align: 'end', width: '5rem' },
  ]
  let taskSort = $state<Sort | null>(null)
  const events = Array.from({ length: 5000 }, (_, i) => ({
    seq: i + 1,
    words: `Event ${i + 1}: a try of T00${(i % 90) + 10} ended`,
  }))

  const agentSample = [
    '## What I changed',
    '',
    'The beetle now **turns around** at ledges; see `beetle.gd`.',
    '',
    '- Added a ledge probe',
    '- Kept the patrol speed',
    '',
    'Raw HTML stays text: \u003cscript>alert(1)\u003c/script> and [a javascript link](javascript:alert(1)).',
    '![a remote image](https://example.org/x.png) is not loaded; [a web link](https://example.org) opens in a new tab.',
  ].join('\n')
  const checkOutput = Array.from(
    { length: 28 },
    (_, i) => `ok ${i + 1} - beetle ${i % 2 ? 'turns at the ledge' : 'keeps patrolling'}`,
  ).join('\n')
</script>

<div class="kit" data-testid="kit-page">
  <h1>Component kit</h1>
  <p class="lead">Every primitive in every state. Switch the theme in the top bar to see both.</p>

  <section aria-labelledby="k-buttons">
    <h2 id="k-buttons">Buttons</h2>
    <div class="row">
      <Button variant="primary">Answer and retry</Button>
      <Button>Show details</Button>
      <Button variant="quiet">Dismiss</Button>
      <Button variant="danger" icon="stop">Stop the run</Button>
      <Button variant="primary" busy>Sending</Button>
      <Button disabled>Not available</Button>
      <Button size="sm" icon="plus">Add</Button>
      <Button href="/">A link that looks like a button</Button>
    </div>
    <div class="row">
      <IconButton icon="refresh" label="Refresh" />
      <IconButton icon="panel" label="Show the side panel" pressed />
      <IconButton icon="close" label="Close" size="sm" />
      <IconButton icon="more" label="More actions" disabled />
    </div>
  </section>

  <section aria-labelledby="k-state">
    <h2 id="k-state">State pills and badges</h2>
    <div class="row">
      {#each TONES as tone (tone)}<StatePill {tone} label={toneWords[tone]} />{/each}
    </div>
    <div class="row">
      <StatePill tone="run" label="Working" detail="2 agents" pulse />
      <StatePill tone="mute" label="Idle" detail="nothing eligible" />
      <StatePill tone="bad" label="Stopped by you" />
      <StatePill tone="ok" label="Done" size="sm" />
    </div>
    <div class="row">
      <Badge>12</Badge>
      <Badge tone="accent">3</Badge>
      {#each TONES as tone (tone)}<Badge {tone}>{tone}</Badge>{/each}
      <Badge tone="warn" label="2 questions for you">2</Badge>
    </div>
  </section>

  <section aria-labelledby="k-panels">
    <h2 id="k-panels">Panels</h2>
    <div class="grid">
      <Panel title="Right now" subtitle="2 lanes">
        {#snippet actions()}<Button size="sm" variant="quiet">Open Agents</Button>{/snippet}
        <p>A titled card with optional actions.</p>
      </Panel>
      <Panel title="Technical issues" count={4} collapsible bind:collapsed>
        <p>Collapsed by default; the count shows what is inside.</p>
      </Panel>
    </div>
  </section>

  <section aria-labelledby="k-time">
    <h2 id="k-time">Time</h2>
    <dl class="facts">
      <dt>Relative</dt>
      <dd><RelativeTime at={started} /> (hover for the absolute time and zone)</dd>
      <dt>Live duration</dt>
      <dd><Duration from={started} seconds /></dd>
      <dt>Fixed duration</dt>
      <dd><Duration ms={3_900_000} /></dd>
      <dt>Unknown</dt>
      <dd><RelativeTime at={null} /></dd>
    </dl>
  </section>

  <section aria-labelledby="k-meters">
    <h2 id="k-meters">Meters</h2>
    <div class="stack">
      <Meter value={14} max={60} label="Elapsed of the time limit" text="14 min of 60 min" />
      <Meter value={52} max={60} label="Elapsed of the time limit" text="52 min of 60 min" />
      <Meter value={236} max={236} label="Tool calls of the budget" text="236 of about 236 tool calls" />
    </div>
  </section>

  <section aria-labelledby="k-feedback">
    <h2 id="k-feedback">Banners, toasts and tooltips</h2>
    <div class="stack">
      <Banner tone="warn" icon="refresh">Reconnecting… showing the state as of 12 s ago.</Banner>
      <Banner tone="bad">The server was updated. Reload the page to continue.</Banner>
      <Banner tone="ok">Everything you answered has been applied.</Banner>
    </div>
    <div class="row">
      <Button onclick={() => toasts.show('Answer queued for E0041')}>Show a toast</Button>
      <Button onclick={() => toasts.show('The command failed: the task changed meanwhile.', { tone: 'bad' })}
        >Show an error toast</Button
      >
      <Tooltip text="Tooltips appear on hover and on keyboard focus.">
        {#snippet children(tip)}<Button {...tip}>Focus me</Button>{/snippet}
      </Tooltip>
      <span>Keys: <Kbd keys={['Ctrl', 'K']} /> <Kbd keys={['g', 'n']} /></span>
    </div>
  </section>

  <section aria-labelledby="k-states">
    <h2 id="k-states">Empty, loading and error</h2>
    <div class="grid">
      <Panel title="Empty">
        <EmptyState title="Nothing needs you" icon="check" compact>
          <p>Questions Ratchet asks you appear here as soon as they are opened.</p>
        </EmptyState>
      </Panel>
      <Panel title="Loading"><Skeleton lines={4} /></Panel>
    </div>
    <ErrorState
      title="The project could not be read"
      message="state.json is not valid JSON (line 1)."
      hint="Ratchet may be replacing it right now; this usually clears within seconds."
      onretry={() => {}}
    />
  </section>

  <section aria-labelledby="k-tabs">
    <h2 id="k-tabs">Tabs and menus</h2>
    <Tabs
      tabs={[
        { id: 'you', label: 'For you', count: 1 },
        { id: 'tech', label: 'Technical issues', count: 4 },
      ]}
      bind:selected={tab}
      label="Questions"
    >
      {#snippet panel(id)}<p>{id === 'you' ? 'Product decisions for you.' : 'Issues for the run operator.'}</p>{/snippet}
    </Tabs>
    <div class="row">
      <Menu
        label="Basket"
        testid="kit-menu"
        items={[
          { id: 'a', label: 'Basket', hint: 'observing' },
          { id: 'b', label: 'demo-site', hint: 'operate' },
          { id: 'c', label: 'Remove this project', danger: true },
          { id: 'd', label: 'Not available', disabled: true },
        ]}
      />
      <Menu label="More actions" icon="more" showLabel={false} align="start" items={[{ id: 'x', label: 'Copy the id' }]} />
    </div>
  </section>

  <section aria-labelledby="k-dialogs">
    <h2 id="k-dialogs">Dialogs</h2>
    <div class="row">
      <Button onclick={() => (dialogOpen = true)} data-testid="kit-open-dialog">Open a dialog</Button>
      <Button variant="danger" onclick={() => (confirmOpen = true)}>Stop the run…</Button>
    </div>
    <Dialog bind:open={dialogOpen} title="Add a project" description="Pick a repository on this machine.">
      <p>Dialog content: fields, a list of candidates.</p>
      {#snippet footer()}<Button variant="quiet" onclick={() => (dialogOpen = false)}>Cancel</Button><Button
          variant="primary"
          onclick={() => (dialogOpen = false)}>Add</Button
        >{/snippet}
    </Dialog>
    <ConfirmDialog
      bind:open={confirmOpen}
      title="Stop the run?"
      consequence="This stops 2 running agents now: the worker on T0072 (try 1, 14 min in) and the reviewer on T0071. Their work in progress is discarded."
      confirmLabel="Stop the run"
      danger
      onconfirm={() => (confirmOpen = false)}
    />
  </section>

  <section aria-labelledby="k-table">
    <h2 id="k-table">Table</h2>
    <Table columns={taskColumns} rows={taskRows} key={(r) => r.id} caption="Tasks" bind:sort={taskSort} onactivate={() => {}}>
      {#snippet cell(row, column)}
        {#if column.id === 'id'}<code>{row.id}</code>{:else if column.id === 'title'}{row.title}{:else if column.id === 'state'}{row.state}{:else}{row.tries}{/if}
      {/snippet}
    </Table>
  </section>

  <section aria-labelledby="k-virtual">
    <h2 id="k-virtual">Virtual list (5,000 rows)</h2>
    <div class="vlist">
      <VirtualList items={events} getKey={(e) => e.seq} height="220px" label="Events" testid="kit-vlist">
        {#snippet children(event)}<p class="event">{event.words}</p>{/snippet}
      </VirtualList>
    </div>
  </section>

  <section aria-labelledby="k-agent">
    <h2 id="k-agent">Agent text and code</h2>
    <div class="grid">
      <Panel title="Markdown from an agent">
        <AgentText text={agentSample} markdown author="The worker wrote:" testid="kit-agent-text" />
      </Panel>
      <Panel title="Plain agent text">
        <AgentText text={agentSample} author="The reviewer wrote:" maxChars={160} />
      </Panel>
    </div>
    <CodeBlock code={checkOutput} label="check output" maxLines={8} />
    <CodeBlock code="Error: expected beetle to turn at x=12\n    at test/beetle.test.js:41" label="failure" tone="bad" wrap />
  </section>

  <section aria-labelledby="k-diff">
    <h2 id="k-diff">Comparing two texts</h2>
    <div data-testid="kit-diff">
      <DiffView
        before={'# Decisions\n\n- Keep each task to one function and its check.'}
        after={'# Decisions\n\n- Keep each task to one function and its check.\n- From the lead.'}
        beforeLabel="Version 2"
        afterLabel="Version 3"
      />
    </div>
  </section>

  <section aria-labelledby="k-icons">
    <h2 id="k-icons">Icons</h2>
    <ul class="icons">
      {#each iconNames as name (name)}<li><Icon {name} size={20} /><span>{name}</span></li>{/each}
    </ul>
  </section>
</div>

<style>
  .kit {
    max-width: 1100px;
    padding: var(--sp-6);
    display: flex;
    flex-direction: column;
    gap: var(--sp-8);
  }
  .lead {
    color: var(--text-dim);
    margin-top: calc(-1 * var(--sp-6));
  }
  section {
    display: flex;
    flex-direction: column;
    gap: var(--sp-3);
  }
  .row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sp-2);
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
    gap: var(--sp-3);
  }
  .stack {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    max-width: 520px;
  }
  .facts {
    display: grid;
    grid-template-columns: max-content 1fr;
    gap: var(--sp-1) var(--sp-4);
    margin: 0;
  }
  dt {
    color: var(--text-dim);
  }
  dd {
    margin: 0;
  }
  .icons {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(110px, 1fr));
    gap: var(--sp-2);
  }
  .icons li {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    color: var(--text-dim);
    font-size: var(--fs-12);
  }
  .vlist {
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
  }
  .event {
    padding: 6px var(--sp-3);
    border-bottom: 1px solid var(--border);
    font-size: var(--fs-13);
  }
  @media (max-width: 699px) {
    .kit {
      padding: var(--sp-4);
    }
  }
</style>
