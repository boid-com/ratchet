<script lang="ts">
  import VirtualList from '../../src/lib/ui/VirtualList.svelte'

  let { count }: { count: number } = $props()
  const items = $derived(Array.from({ length: count }, (_, i) => ({ id: i, text: `event ${i}` })))
</script>

<VirtualList {items} getKey={(item) => item.id} height="300px" label="Events" testid="vlist">
  {#snippet children(item)}<p class="row">{item.text}</p>{/snippet}
</VirtualList>
