<script lang="ts">
  import type { LiveClient } from '../../src/lib/live/client.svelte.ts'
  import { useProject } from '../../src/lib/live/use.svelte.ts'

  let { client, id }: { client: LiveClient; id: string | null } = $props()
  // svelte-ignore state_referenced_locally (the client is fixed for the life of the harness)
  const project = useProject(() => id, client)
</script>

<p data-testid="status">{project.current?.status ?? 'none'}</p>
<p data-testid="tasks">{project.current?.tasks.size ?? 0}</p>
