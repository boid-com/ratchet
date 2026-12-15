// Browser half of `ratchet-view` (stage 0, the spike): a "Ratchet" page from DSH's left sidebar that shows one
// project's task counts, pushed by the Host half (`/api/ratchet-view/stream`, NDJSON). Plain JavaScript in DSH's
// module-loader form (the decoration template); the page asks only the DSH host, never the Ratchet UI server.
window.__ModuleLoader__.load({
  id: '@local/ratchet-view',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const PANEL = 'ratchet-view'

    /** Read the Host half's NDJSON stream, calling `onLine` for each parsed line, until `signal` aborts. */
    async function follow(signal, onLine) {
      const response = await fetch(new URL('api/ratchet-view/stream', document.baseURI), { signal, credentials: 'same-origin' })
      if (!response.ok || response.body === null) throw new Error(`the DSH host answered ${response.status}`)
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let rest = ''
      for (;;) {
        const { value, done } = await reader.read()
        if (done) return
        rest += decoder.decode(value, { stream: true })
        const lines = rest.split('\n')
        rest = lines.pop() ?? ''
        for (const line of lines) if (line.trim() !== '') onLine(JSON.parse(line))
      }
    }

    const text = (color) => ({ color: `var(--dsw-alias-label-${color})` })

    /**
     * The sessions this DSH host knows (stage 0, question 3), each openable in DSH's own conversation view through
     * `openSession`, which the registration's inject passes in (`ctx.uiWorkspace.openSession`).
     */
    function StoredSessions({ openSession }) {
      const [state, setState] = React.useState({ sessions: null, error: null })
      React.useEffect(() => {
        const controller = new AbortController()
        fetch(new URL('api/ratchet-view/sessions', document.baseURI), { signal: controller.signal, credentials: 'same-origin' })
          .then((response) => response.json())
          .then((body) => setState({ sessions: body.sessions ?? null, error: body.error ?? null }))
          .catch((error) => {
            if (!controller.signal.aborted) setState({ sessions: null, error: String(error.message ?? error) })
          })
        return () => controller.abort()
      }, [])
      if (state.error !== null) return h('p', { 'data-testid': 'ratchet-view-sessions-error', style: text('tertiary') }, state.error)
      if (state.sessions === null) return null
      return h(
        'div',
        { 'data-testid': 'ratchet-view-sessions', style: { marginTop: 24 } },
        h('h2', { style: { fontSize: 14, margin: '0 0 8px', ...text('secondary') } }, `Stored sessions: ${state.sessions.length}`),
        ...state.sessions.map((session) =>
          h(
            'p',
            { key: session.id, style: { margin: '4px 0', fontSize: 13 } },
            h('code', null, session.id),
            ' ',
            h(
              'button',
              { type: 'button', 'data-testid': 'ratchet-view-open-session', onClick: () => openSession(session.id) },
              'Open',
            ),
          ),
        ),
      )
    }

    function RatchetPage({ openSession }) {
      const [state, setState] = React.useState({ summary: null, error: null, updates: 0 })
      React.useEffect(() => {
        const controller = new AbortController()
        follow(controller.signal, (line) =>
          setState((previous) =>
            line.summary !== undefined
              ? { summary: line.summary, error: null, updates: previous.updates + 1 }
              : { ...previous, error: line.error ?? 'unknown' },
          ),
        ).catch((error) => {
          if (!controller.signal.aborted) setState((previous) => ({ ...previous, error: String(error.message ?? error) }))
        })
        return () => controller.abort()
      }, [])
      const { summary, error, updates } = state
      return h(
        'section',
        { 'data-testid': 'ratchet-view-page', style: { padding: '24px 32px', overflow: 'auto', ...text('primary') } },
        h('h1', { style: { fontSize: 20, margin: '0 0 12px' } }, 'Ratchet'),
        summary === null
          ? h('p', { 'data-testid': 'ratchet-view-loading', style: text('tertiary') }, error === null ? 'Reading…' : '')
          : h(
              'div',
              null,
              h('p', { style: { margin: '0 0 4px', ...text('secondary') } }, summary.project.name),
              h(
                'p',
                { 'data-testid': 'ratchet-view-tasks', style: { fontSize: 32, margin: '4px 0' } },
                `${summary.tasks} ${summary.tasks === 1 ? 'task' : 'tasks'}`,
              ),
              h(
                'p',
                { 'data-testid': 'ratchet-view-counts', style: text('secondary') },
                `${summary.accepted} accepted, ${summary.running} running`,
              ),
              h('p', { 'data-testid': 'ratchet-view-updates', style: { fontSize: 12, ...text('tertiary') } }, `updates received: ${updates}`),
            ),
        error === null
          ? null
          : h('p', { role: 'alert', 'data-testid': 'ratchet-view-error', style: { color: 'var(--dsw-alias-state-error-primary)' } }, error),
        h(StoredSessions, { openSession }),
      )
    }

    /** The sidebar entry's icon: a ratchet's pawl and wheel, drawn in the label colour. */
    function RatchetIcon() {
      return h(
        'svg',
        { viewBox: '0 0 24 24', width: 18, height: 18, 'aria-hidden': true, fill: 'none', stroke: 'currentColor', strokeWidth: 2 },
        h('circle', { cx: 12, cy: 12, r: 7 }),
        h('path', { d: 'M12 5v3M19 12h-3M12 19v-3M5 12h3' }),
      )
    }

    /**
     * Show a stored session in DSH's own conversation view. DSH's client opens only ids its session list holds, and a
     * log placed in the store from outside is not in it until the list is read again (as DSH's chat import does).
     */
    async function openStoredSession(ctx, id) {
      await ctx.sessions.refresh().catch((error) => console.warn('[ratchet-view] session list refresh failed', error))
      ctx.uiWorkspace.openSession(id)
    }

    return {
      inject: ['slots', 'uiWorkspace', 'sessions'],
      apply(ctx) {
        ctx.slots.inject('main', () =>
          ctx.slots.register(
            { name: 'main', key: PANEL, inject: () => ({ openSession: (id) => openStoredSession(ctx, id) }) },
            RatchetPage,
          ),
        )
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register({ name: 'sidebar.panellist', id: PANEL, order: 50, label: () => 'Ratchet' }, RatchetIcon),
        )
      },
    }
  },
})
