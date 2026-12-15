<script lang="ts">
  /**
   * A value against a limit: a thin bar plus the words. The bar turns `warn` from 80 % and `bad` at the
   * limit, and the words always say the numbers, so colour is not the only signal.
   */
  let {
    value,
    max,
    label,
    text,
    warnAt = 0.8,
    testid,
  }: {
    value: number
    max: number
    /** What is measured, for assistive technology ("elapsed of the time limit"). */
    label: string
    /** Visible words; defaults to "value of max". */
    text?: string | undefined
    warnAt?: number | undefined
    testid?: string | undefined
  } = $props()

  const ratio = $derived(max > 0 ? Math.max(0, value / max) : 0)
  const tone = $derived(ratio >= 1 ? 'bad' : ratio >= warnAt ? 'warn' : 'run')
</script>

<span class="meter" data-testid={testid} data-tone={tone}>
  <span
    class="track"
    role="meter"
    aria-label={label}
    aria-valuemin={0}
    aria-valuemax={max}
    aria-valuenow={Math.min(value, max)}
    aria-valuetext={text ?? `${value} of ${max}`}
  >
    <span class="fill {tone}" style:width={`${Math.min(1, ratio) * 100}%`}></span>
  </span>
  <span class="text">{text ?? `${value} of ${max}`}</span>
</span>

<style>
  .meter {
    display: inline-flex;
    align-items: center;
    gap: var(--sp-2);
    min-width: 0;
  }
  .track {
    position: relative;
    flex: 1 1 64px;
    min-width: 40px;
    height: 4px;
    border-radius: 2px;
    background: var(--surface-2);
    overflow: hidden;
  }
  .fill {
    position: absolute;
    inset: 0 auto 0 0;
    border-radius: 2px;
    transition: width var(--dur) var(--ease);
  }
  .fill.run {
    background: var(--run);
  }
  .fill.warn {
    background: var(--warn);
  }
  .fill.bad {
    background: var(--bad);
  }
  .text {
    color: var(--text-dim);
    font-size: var(--fs-12);
    white-space: nowrap;
  }
</style>
