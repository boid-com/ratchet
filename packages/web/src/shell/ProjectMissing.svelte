<script lang="ts">
  import Button from '../lib/ui/Button.svelte'
  import EmptyState from '../lib/ui/EmptyState.svelte'

  /**
   * UX-6 for every page of a project that is not on this server: said once by the shell, in place of the
   * page, so no section waits for a project that will never come or tells the user to reload.
   */
  let { projectId, why }: { projectId: string; why: 'unknown' | 'gone' } = $props()
</script>

{#if why === 'gone'}
  <EmptyState title="This project is no longer here" icon="projects" testid="project-gone">
    <p>It was removed from this server. Its files were not touched.</p>
    {#snippet actions()}<Button href="/">All projects</Button>{/snippet}
  </EmptyState>
{:else}
  <EmptyState title={`There is no project called ${projectId} on this server`} icon="projects" testid="project-unknown">
    <p>The link may be old, or the project was added to another Ratchet UI server.</p>
    {#snippet actions()}<Button variant="primary" href="/">All projects</Button>{/snippet}
  </EmptyState>
{/if}
