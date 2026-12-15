<script lang="ts">
  import Banner from '../../lib/ui/Banner.svelte'
  import { previewReach } from './reach.svelte.ts'

  /**
   * One plain notice instead of blank previews (F-FU1) when this browser cannot reach the preview origin:
   * what is wrong, the port to forward, and that the rest of the page is unaffected. It goes by itself when
   * the port answers. The previews stay on their own origin (ruling 19, SEC-4): this notice is the fix.
   */
</script>

{#if previewReach.state === 'unreachable'}
  <Banner tone="warn" testid="preview-unreachable">
    <p>
      <strong>Previews cannot be shown: this browser cannot reach the preview port, {previewReach.port}.</strong>
      What agents made is served from that second port of this server ({previewReach.origin}), apart from this interface, so that
      it cannot reach your data. If you reach Ratchet UI through a tunnel or a forwarded port, forward port {previewReach.port} as
      well; otherwise the preview server is blocked or not running.
    </p>
    <p>Everything else on this page works without it. This notice goes away by itself when the port answers.</p>
  </Banner>
{/if}

<style>
  p {
    margin: 0;
  }
  p + p {
    margin-top: 4px;
  }
</style>
