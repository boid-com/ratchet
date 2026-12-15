/**
 * The operator may start the server from a shell signed in to unrelated
 * services. Never pass that whole shell to a project command. A server owner
 * can opt in to individual variables by name without copying their values
 * into the project database. Per-project runner settings remain explicit.
 */
const BASE = [
  'HOME',
  'PATH',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'TEMP',
  'TMP',
  'LANG',
  'LANGUAGE',
  'TZ',
  'TERM',
  'NO_COLOR',
  'FORCE_COLOR',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
  'XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS',
  'DSH_HOME',
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'SystemRoot',
  'COMSPEC',
  'PATHEXT',
]

export function childEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  const requested = (source.RATCHET_UI_PASS_ENV ?? '').split(',').map((name) => name.trim())
  const locale = Object.keys(source).filter((name) => /^LC_[A-Z_]+$/.test(name))
  for (const name of [...BASE, ...locale, ...requested]) {
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name) || name === '__proto__') continue
    const value = source[name]
    if (typeof value === 'string') out[name] = value
  }
  return out
}
