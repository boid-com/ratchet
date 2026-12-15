<script lang="ts">
  import type { Preview } from '@ratchet-ui/shared'
  import type { PreviewsStore } from '../previews.svelte.ts'
  import { previewReach } from '../reach.svelte.ts'

  /**
   * A text preview (a log, a JSON or text file) as the page shows it: its text from the interface's own
   * origin, masked like every other text (SEC-5), as inert text. The file as written is a separate download
   * by name, from the preview origin, and says that it is not masked.
   */
  let { preview, store }: { preview: Preview; store: PreviewsStore } = $props()

  const previewId = $derived(preview.id)
  const shown = $derived(store.text(previewId))
  const fileName = $derived(preview.name?.split('/').at(-1) ?? preview.label)

  /**
   * The download asks for its address when it is clicked: one shown on opening expires after ten minutes
   * (ruling 19), and the owner may read a long log for longer than that. The cached address serves while it
   * has a minute left; otherwise a new one is asked for, and the file is fetched from that.
   */
  let fetching = false
  async function download(event: MouseEvent): Promise<void> {
    if (fetching) return
    event.preventDefault()
    const own = event.currentTarget as HTMLAnchorElement
    fetching = true
    try {
      const fresh = await store.access(previewId)
      const link = document.createElement('a')
      link.href = fresh.url
      link.download = fileName
      link.rel = 'noopener'
      link.click()
    } catch {
      // No address now (the server is away): the link's own address is tried as it is.
      own.click()
    } finally {
      fetching = false
    }
  }

  function size(bytes: number): string {
    if (bytes < 1024) return `${bytes} bytes`
    if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  }
</script>

{#await shown}
  <p class="dim">Opening…</p>
{:then read}
  <!-- svelte-ignore a11y_no_noninteractive_tabindex (a scrolling region the keyboard must be able to scroll) -->
  <pre class="text" data-testid="viewer-text" tabindex="0" aria-label="{preview.label}, masked">{read.text || '(empty)'}</pre>
  <p class="dim small" data-testid="viewer-text-note">
    Shown with anything that looks like a key or a password masked.
    {#if read.shownBytes < read.bytes}
      These are the first {size(read.shownBytes)} of {size(read.bytes)}; the download has the rest.
    {/if}
  </p>
{:catch error}
  <p class="error" role="alert">This file cannot be shown: {error instanceof Error ? error.message : String(error)}</p>
{/await}
{#if previewReach.state === 'unreachable'}
  <p class="dim small" data-testid="viewer-raw-unreachable">
    The file as written is a download from the preview port, which this browser cannot reach now.
  </p>
{:else}
  {#await store.access(previewId) then access}
    <p class="small">
      <a href={access.url} download={fileName} onclick={download} data-testid="viewer-raw-download">Download {fileName} as written</a>
      <span class="dim">({preview.bytes !== null ? `${size(preview.bytes)}, ` : ''}not masked)</span>
    </p>
  {/await}
{/if}

<style>
  .text {
    margin: 0;
    max-height: 480px;
    overflow: auto;
    padding: var(--sp-2) var(--sp-3);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
    font-family: var(--mono);
    font-size: var(--fs-12);
    line-height: 1.5;
    white-space: pre;
    tab-size: 4;
  }
  .text:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: 2px;
  }
  .dim {
    color: var(--text-dim);
  }
  .small {
    font-size: var(--fs-12);
    margin: 0;
  }
  .error {
    color: var(--bad);
  }
</style>
