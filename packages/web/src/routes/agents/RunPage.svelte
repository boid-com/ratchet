<script lang="ts">
  import TranscriptView from '../../lib/transcript/TranscriptView.svelte'
  import type { ViewProps } from '../../router.ts'

  /** One agent run, full page: `/p/:project/runs/:run` (RULINGS 13). */
  let { params }: ViewProps = $props()
</script>

<div class="page" data-testid="run-page">
  <!-- The router keeps this page from run to run: each run starts with its own follow, search and open rows. -->
  {#key `${params.project}/${params.run}`}
    <TranscriptView project={params.project ?? ''} runId={params.run ?? ''} />
  {/key}
</div>

<style>
  .page {
    height: 100%;
    min-height: 0;
    padding: var(--sp-4);
    display: flex;
    flex-direction: column;
  }
  @media (max-width: 700px) {
    .page {
      padding: var(--sp-2);
    }
  }
</style>
