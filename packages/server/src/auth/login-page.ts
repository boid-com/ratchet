/**
 * The login page: the one page served without a session. Self-contained (no script or style from
 * elsewhere), it posts the token to `/api/login` and returns to where the user came from.
 */
export const LOGIN_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Ratchet UI — log in</title>
<style>
:root { color-scheme: light dark; --bg: #f6f7f9; --card: #fff; --ink: #1d2330; --muted: #5d6675; --line: #d5d9e0; --accent: #2457c5; --bad: #b42318; }
@media (prefers-color-scheme: dark) { :root { --bg: #14171c; --card: #1d2128; --ink: #e8ebf0; --muted: #a3acba; --line: #39404c; --accent: #8ab4ff; --bad: #ff8a80; } }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: var(--bg); color: var(--ink); font: 16px/1.5 system-ui, sans-serif; }
main { width: min(420px, calc(100vw - 32px)); background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 24px; }
h1 { font-size: 1.25rem; margin: 0 0 8px; }
p { color: var(--muted); margin: 0 0 16px; }
label { display: block; font-weight: 600; margin-bottom: 6px; }
input { width: 100%; box-sizing: border-box; padding: 10px 12px; border: 1px solid var(--line); border-radius: 8px; background: transparent; color: var(--ink); font: inherit; }
button { margin-top: 16px; width: 100%; padding: 10px 12px; border: 0; border-radius: 8px; background: var(--accent); color: var(--bg); font: inherit; font-weight: 600; cursor: pointer; }
#problem { color: var(--bad); margin: 12px 0 0; min-height: 1.5em; }
code { font-family: ui-monospace, monospace; }
</style>
</head>
<body>
<main>
<h1>Log in to Ratchet UI</h1>
<p>Paste the token this server printed, or run <code>ratchet-ui token</code> on the machine it runs on.</p>
<form id="login">
<label for="token">Token</label>
<input id="token" name="token" type="password" autocomplete="current-password" required data-testid="login-token">
<button type="submit" data-testid="login-submit">Log in</button>
<p id="problem" role="alert" aria-live="polite"></p>
</form>
</main>
<script>
// The page asked for (\`?next=\`): a page of this server only, never another site, never the login again.
function returnTo() {
  const next = new URLSearchParams(location.search).get('next') ?? '/'
  const target = new URL(next, location.origin)
  if (!next.startsWith('/') || target.origin !== location.origin || target.pathname === '/login') return '/'
  return target.pathname + target.search + target.hash
}
document.getElementById('login').addEventListener('submit', async (event) => {
  event.preventDefault()
  const problem = document.getElementById('problem')
  problem.textContent = ''
  const response = await fetch('/api/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-ratchet-ui': '1' },
    body: JSON.stringify({ token: document.getElementById('token').value.trim() }),
  }).catch(() => null)
  if (response && response.ok) location.replace(returnTo())
  else problem.textContent = response ? 'That is not the token of this server.' : 'The server cannot be reached.'
})
</script>
</body>
</html>
`
