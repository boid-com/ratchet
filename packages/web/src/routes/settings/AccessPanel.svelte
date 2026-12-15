<script lang="ts">
  import { type Me, MeSchema } from '@ratchet-ui/shared'
  import { api, errorWords, readForView } from '../../lib/live/api.ts'
  import Button from '../../lib/ui/Button.svelte'
  import Panel from '../../lib/ui/Panel.svelte'

  /**
   * Access (UX §5.9, PRODUCT SEC-1): where this interface answers, whether it asks for a login, and whose
   * name its actions carry (ruling 24), read from `GET /api/me`; and, when a login is required, the way to
   * sign this browser out (`POST /api/logout`, then the login page).
   */
  let { leave = (path: string) => location.replace(path) }: { leave?: ((path: string) => void) | undefined } = $props()

  let me = $state<Me | null>(null)
  let problem = $state<string | null>(null)
  let signingOut = $state(false)
  let signOutProblem = $state<string | null>(null)

  async function signOut(): Promise<void> {
    signingOut = true
    signOutProblem = null
    try {
      await api.post('/api/logout', {}, null)
      leave('/login')
    } catch (error) {
      signOutProblem = `Not signed out: ${errorWords(error)}`
      signingOut = false
    }
  }

  $effect(() => {
    return readForView(
      '/api/me',
      MeSchema,
      (answer) => {
        me = answer
      },
      (message) => {
        problem = message
      },
    )
  })
</script>

<Panel title="Access" subtitle="Who can reach this interface and whose name its actions carry." testid="access">
  {#if problem !== null}
    <p class="dim">The access settings could not be read: {problem}</p>
  {:else if me === null}
    <p class="dim">Reading…</p>
  {:else}
    <dl>
      <dt>Address</dt>
      <dd><code>{location.origin}</code></dd>
      <dt>Login</dt>
      <dd data-testid="access-login">
        {me.loginRequired
          ? 'Required for every page, call and live connection.'
          : 'Not required: the server answers on this machine only. Start it with --require-login to require one.'}
      </dd>
      <dt>Projects</dt>
      <dd data-testid="access-observe-only">
        {me.observeOnly
          ? 'Only watched: the server was started with --observe-only, so it runs no Ratchet command on any project and none can be switched to operate.'
          : 'Each observed or operated, as its mode says.'}
      </dd>
      <dt>Actions</dt>
      <dd data-testid="access-actor">Recorded in Ratchet’s journal as <code>ui:{me.user}</code>.</dd>
      <dt>Login token</dt>
      <dd>Printed by <code>ratchet-ui token</code> on this machine; never shown here.</dd>
      {#if me.loginRequired && me.authenticated}
        <dt>This browser</dt>
        <dd class="session" data-testid="access-session">
          <span>
            Signed in. Signing out ends the sign-in here only; to end every one, stop the server, delete its token file
            and start it again (a new token is made).
          </span>
          <span class="sign-out">
            <Button size="sm" onclick={signOut} disabled={signingOut} data-testid="sign-out">Sign out</Button>
            {#if signOutProblem !== null}<span class="bad" role="alert" data-testid="sign-out-problem">{signOutProblem}</span>{/if}
          </span>
        </dd>
      {/if}
    </dl>
  {/if}
</Panel>

<style>
  dl {
    display: grid;
    grid-template-columns: max-content minmax(0, 1fr);
    gap: var(--sp-1) var(--sp-3);
    margin: 0;
    font-size: var(--fs-13);
  }
  dt {
    color: var(--text-faint);
  }
  dd {
    margin: 0;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  code {
    font-family: var(--mono);
    font-size: var(--fs-12);
  }
  .session {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    align-items: flex-start;
  }
  .sign-out {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sp-2);
  }
  .bad {
    color: var(--bad);
  }
  .dim {
    margin: 0;
    color: var(--text-dim);
    font-size: var(--fs-13);
  }
  @media (max-width: 699px) {
    dl {
      grid-template-columns: minmax(0, 1fr);
    }
    dt {
      margin-top: var(--sp-1);
    }
  }
</style>
