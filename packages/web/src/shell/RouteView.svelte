<script lang="ts">
  import ErrorState from '../lib/ui/ErrorState.svelte'
  import Skeleton from '../lib/ui/Skeleton.svelte'
  import type { Match, RouteDef, View } from '../router.ts'
  import NotFound from './NotFound.svelte'

  let { match, pathname }: { match: Match | null; pathname: string } = $props()

  type Loader = NonNullable<RouteDef['load']>
  /**
   * One import per loader, shared by every visit; a failed import is forgotten so it can be retried. Keyed by
   * the loader, not the route: routes that share one (`review`, `review/:commit`) get the same promise, so
   * moving between them keeps the page mounted.
   */
  const loading = new Map<Loader, Promise<View>>()
  let attempt = $state(0)

  function load(loader: Loader, _attempt: number): Promise<View> {
    let pending = loading.get(loader)
    if (!pending) {
      pending = loader().then((module) => module.default)
      pending.catch(() => loading.delete(loader))
      loading.set(loader, pending)
    }
    return pending
  }

  // Derived from the loader alone: new params (or another route with the same loader) leave the promise, and so
  // the `{#await}` and the page under it, untouched; the page gets the new params as props.
  const loader = $derived(match?.route.load ?? null)
  const view = $derived(loader === null ? null : load(loader, attempt))
</script>

{#if match === null}
  <NotFound {pathname} />
{:else if match.route.component}
  {@const View = match.route.component}
  <View params={match.params} />
{:else if view === null}
  <div class="loading">
    <ErrorState title={`The ${match.route.title} page has nothing to show`} message="This route has no page." />
  </div>
{:else}
  {#await view}
    <div class="loading"><Skeleton lines={6} label={`Loading ${match.route.title}`} /></div>
  {:then View}
    <View params={match.params} />
  {:catch error}
    <div class="loading">
      <ErrorState
        title={`The ${match.route.title} page could not be loaded`}
        message={error instanceof Error ? error.message : String(error)}
        hint="The server may have been updated. Try again, or reload the page."
        onretry={() => attempt++}
      />
    </div>
  {/await}
{/if}

<style>
  .loading {
    padding: var(--sp-6);
    max-width: 720px;
  }
</style>
