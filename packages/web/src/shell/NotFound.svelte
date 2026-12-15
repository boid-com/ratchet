<script lang="ts">
  import Button from '../lib/ui/Button.svelte'
  import EmptyState from '../lib/ui/EmptyState.svelte'
  import { projectHref, projectOf } from '../router.ts'

  let { pathname }: { pathname: string } = $props()

  const project = $derived(projectOf(pathname))
</script>

<div class="page" data-testid="not-found">
  <EmptyState title="There is no page here" icon="question">
    <p>
      Nothing in Ratchet UI lives at <code>{pathname}</code>. The link may be mistyped, or it may point to a
      page from a newer version.
    </p>
    {#snippet actions()}
      {#if project}<Button variant="primary" href={projectHref(project, 'now')}>Open this project's Now page</Button>{/if}
      <Button href="/">All projects</Button>
    {/snippet}
  </EmptyState>
</div>

<style>
  .page {
    padding: var(--sp-8) var(--sp-4);
  }
  code {
    overflow-wrap: anywhere;
  }
</style>
