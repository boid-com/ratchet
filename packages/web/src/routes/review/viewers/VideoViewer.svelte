<script lang="ts">
  import type { Marker } from './marks.ts'

  /**
   * A video that scrubs and steps frame by frame (REV-3); plays inline on a phone. Feedback at a moment of it
   * is listed under it with where each item has got to; choosing one goes to that moment (REV-5).
   */
  let {
    url,
    label,
    frameSeconds = 1 / 30,
    time = $bindable(0),
    markers = [],
    start = 0,
    onexpired,
  }: {
    url: string
    label: string
    frameSeconds?: number
    time?: number
    markers?: readonly Marker[]
    /** Where to start (after its address was renewed). */
    start?: number
    /** Loading failed: its address may have expired; called with the time to resume at. */
    onexpired?: (at: number) => void
  } = $props()

  let video = $state<HTMLVideoElement | null>(null)
  let duration = $state(0)
  let paused = $state(true)

  const clock = (s: number) => `${Math.floor(s / 60)}:${(s % 60).toFixed(2).padStart(5, '0')}`

  function step(frames: number): void {
    if (!video) return
    video.pause()
    video.currentTime = Math.min(
      duration || Number.POSITIVE_INFINITY,
      Math.max(0, video.currentTime + frames * frameSeconds),
    )
  }
</script>

<div class="video-viewer" data-testid="video-viewer">
  <!-- svelte-ignore a11y_media_has_caption -->
  <video
    bind:this={video}
    bind:currentTime={time}
    bind:duration
    bind:paused
    src={url}
    controls
    playsinline
    preload="metadata"
    aria-label={label}
    onloadedmetadata={() => {
      if (video && start > 0) video.currentTime = start
    }}
    onerror={() => onexpired?.(video?.currentTime ?? 0)}
    data-testid="video"
  ></video>
  <div class="tools" role="toolbar" aria-label="Frames">
    <button type="button" onclick={() => step(-1)} aria-label="One frame back" data-testid="frame-back">◀︎ frame</button>
    <button type="button" onclick={() => (paused ? video?.play() : video?.pause())} data-testid="play">{paused ? 'Play' : 'Pause'}</button>
    <button type="button" onclick={() => step(1)} aria-label="One frame forward" data-testid="frame-forward">frame ▶︎</button>
    <span class="time" data-testid="video-time">{clock(time)} / {clock(duration || 0)}</span>
  </div>
  {#if markers.length > 0}
    <ul class="markers" aria-label="Feedback at moments of the video">
      {#each markers as marker (marker.id)}
        <li>
          <button
            type="button"
            class="marker {marker.tone}"
            onclick={() => {
              if (!video) return
              video.pause()
              video.currentTime = marker.time
            }}
            data-testid="video-marker"
            data-id={marker.id}><span class="mono">{clock(marker.time)}</span> {marker.label}</button
          >
        </li>
      {/each}
    </ul>
  {/if}
</div>

<style>
  .video-viewer {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
  }
  video {
    width: 100%;
    max-height: 70vh;
    background: #000;
    border-radius: var(--radius);
  }
  .tools {
    display: flex;
    gap: 6px;
    align-items: center;
    flex-wrap: wrap;
    font-size: var(--fs-13);
  }
  .time {
    margin-left: auto;
    font-family: var(--mono);
    color: var(--text-dim);
  }
  button {
    font: inherit;
    color: var(--text);
    background: var(--surface-2);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    padding: 0 10px;
    cursor: pointer;
  }
  .markers {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 4px;
  }
  .marker {
    width: 100%;
    text-align: left;
    border-left: 3px solid var(--run);
  }
  .marker.ok {
    border-left-color: var(--ok);
  }
  .marker.bad {
    border-left-color: var(--bad);
  }
  .marker.wait {
    border-left-color: var(--wait);
  }
  .mono {
    font-family: var(--mono);
  }
</style>
