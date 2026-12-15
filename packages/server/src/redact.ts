/**
 * The one owner of redaction (RULINGS 6, ARCHITECTURE §9.4, PRODUCT SEC-5). Every record the server reads
 * from a project passes through here before it enters the in-memory model, and so does every journal
 * event, transcript string and command result: the reader, the transcript parsers, the journal mirror and
 * the command audit all call these functions. The fixture scrubber reuses them and adds e-mail addresses.
 *
 * Three rules:
 *  1. **Secret fields.** A field whose name says it holds a secret (a token, a password, a credential, an
 *     API or private key, a capacity key) keeps its name but every string under it becomes `REDACTED`.
 *     Numbers and booleans stay: `outputTokens: 8809` is a count, not a secret.
 *  2. **Environments.** Every value of an `env` object (runner environments, the project environment) is
 *     redacted; the variable names stay, so the interface can say which variables a runner sets.
 *  3. **Key-like strings.** Wherever they appear, strings that look like credentials (provider keys, bearer
 *     tokens, private-key blocks, …) are replaced. A value named like a secret (`api_key = …`,
 *     `"password": "…"`, `--token=…`, any case) is replaced only when the value itself looks like one: agent
 *     transcripts are full of code such as `const JUMP_KEY = KEY_SPACE` or `MAX_TOKENS = 4096`, which must
 *     stay readable (`looksLikeSecret`).
 *
 * Configuration is stricter than other records: any field whose name contains `key` is a secret field
 * there (`execution.key`, `capacityKey`, …).
 */

export const REDACTED = '‹redacted›'

/** Field names that hold a secret in any record. Matched case-insensitively against the whole name. */
const SECRET_FIELD =
  /(?:^|[a-z0-9_-])(?:token|secret|secrets|password|passwd|passphrase|credential|credentials|api[-_]?key|private[-_]?key|access[-_]?key|capacity[-_]?key|auth|authorization|cookie)$/i

/** In configuration, any name that mentions a key, token, secret, password or credential. */
const CONFIG_SECRET_FIELD = /key|token|secret|password|passwd|credential|auth/i

/** Field names whose every value is an environment variable. */
const ENV_FIELD = /^(?:env|environment)$/i

/** Values that are never a credential whatever they are named: numbers, keywords, one-word types, code. */
function plainValue(value: string): boolean {
  if (value === '' || value === REDACTED) return true
  if (/^[+-]?\d+(?:\.\d+)?$/.test(value)) return true
  if (/^(?:true|false|null|none|nil|undefined|yes|no)$/i.test(value)) return true
  if (/^(?:str|string|int|integer|bool|boolean|bytes|float|double|number|any|object|char|text)$/i.test(value))
    return true
  // Code: a call, an index, a template, a placeholder, another assignment (`keycode=4194306`), an attribute.
  if (/[()[\]{}<>$\s]/.test(value)) return true
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(value)) return true
  if (/^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)+$/.test(value)) return true
  return false
}

/**
 * Whether a value given to a secret-looking name is itself a credential (RULINGS 6, SEC-5).
 *
 * A password, passphrase or secret is any value that is not plain (a number, a keyword, a one-word type,
 * code); only a short word of letters is spared, which is prose (`password: must be long`). A key or a token
 * is a value of 6 characters or more that is not a plain identifier: agents' code names keys everywhere
 * (`JUMP_KEY = KEY_SPACE`, `MAX_TOKENS = 4096`, `KEY_F12`), while pasted keys and tokens have digits,
 * symbols or a random key's length.
 */
export function looksLikeSecret(raw: string, strong = false): boolean {
  const value = raw.replace(/^["'`]|["'`]$/g, '')
  if (plainValue(value)) return false
  if (strong) return !/^[A-Za-z]{1,7}$/.test(value)
  if (value.length < 6) return false
  // A name without digits (`KEY_SPACE`, `ui_left`, a host such as `devbox`), unless as long as a random key.
  if (/^[A-Za-z_][A-Za-z_.-]*$/.test(value)) return value.length >= 32
  // A constant's name (`KEY_F12`, `KEY_KP_1`).
  if (/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(value)) return false
  return true
}

/**
 * The letters, digits, `_` and `-` around the word that makes a name secret, at most 64 on each side: no name
 * is longer, and an unbounded run is tried again from every word boundary inside a long dashed run of text (a
 * base64url blob), which made masking 512 KB of it take minutes (lane R, FU2).
 */
const NAME_RUN = '[A-Za-z0-9_-]{0,64}'

/** A name starts where a run of those characters starts, never inside one (same reason). */
const NAME_START = '(?<![A-Za-z0-9_-])'

/** Names whose value is a secret whatever it looks like. */
const STRONG_NAME = /pass(?:word|wd|phrase)|secret/i

/** A name that ends in such a word (`PASSWORD`, `db_passphrase`, `client_secret`; not `password_error`). */
const STRONG_NAME_END = /(?:pass(?:word|wd|phrase)|secret)$/i

/**
 * A quoted value with spaces given to such a name is a passphrase (`PASSWORD="correct horse battery"`): the
 * spaces that mean code elsewhere are inside its quotes. Code punctuation still means code.
 */
function quotedPhrase(name: string, value: string): boolean {
  return STRONG_NAME_END.test(name) && /^(["'])[^"'\n]*\s[^"'\n]*\1$/.test(value) && !/[()[\]{}<>$]/.test(value)
}

/**
 * A bare value with spaces given to such a name: in a log, an env file or a config file
 * (`secret=p@ss w0rd`, `password: correct h0rse battery`) the words after its first are the rest of the
 * secret, so the value runs on to the end of the line. It stops where a shell line goes on with something
 * else: another assignment or option, `&&`, `|`, `;`, a quote or an escaped line end.
 */
const STRONG_BARE_PHRASE = new RegExp(
  String.raw`${NAME_START}(${NAME_RUN}(?:pass(?:word|wd|phrase)|secret))(\s*[=:]\s*)([^\s"'` +
    '`' +
    String.raw`,;\\]+(?:[ \t]+(?![A-Za-z_][A-Za-z0-9_-]*[=:]|-|&&|\|)[^\s"'` +
    '`' +
    String.raw`;\\|&]+)+)`,
  'gi',
)

/** The phrase is masked whole when its first word is itself a secret (`password: must be long` is prose). */
function maskPhrase(match: string, name: string, separator: string, phrase: string): string {
  const first = phrase.split(/[ \t]/, 1)[0] ?? ''
  return looksLikeSecret(first, true) ? `${name}${separator}${REDACTED}` : match
}

/**
 * Replace the value of a `name = value` match (the value ends the match) only when the value looks like a
 * credential; its quotes stay. A name that is just `key` says nothing (key bindings, cache keys, hashes).
 */
const ifSecret =
  (nameGroup: number, valueGroup: number) =>
  (match: string, ...groups: string[]): string => {
    const name = groups[nameGroup - 1] ?? ''
    const value = groups[valueGroup - 1] ?? ''
    if (/^-*keys?$/i.test(name)) return match
    if (!quotedPhrase(name, value) && !looksLikeSecret(value, STRONG_NAME.test(name))) return match
    const quote = /^["']/.test(value) ? value.charAt(0) : ''
    return `${match.slice(0, match.length - value.length)}${quote}${REDACTED}${quote}`
  }

/** Names that say they hold a secret, inside a longer name or alone (`api_key`, `PASSWORD`, `authToken`). */
const SECRET_NAME = `${NAME_RUN}(?:key|token|secret|password|passwd|passphrase|credentials?)${NAME_RUN}`

/** Strings that look like credentials. Each replacement keeps the label and drops the secret. */
type Replacement = string | ((match: string, ...groups: string[]) => string)
const SECRET_PATTERNS: readonly [RegExp, Replacement][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, REDACTED],
  [/\bsk-(?:ant-|proj-|or-)?[A-Za-z0-9_-]{16,}/g, REDACTED],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, REDACTED],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, REDACTED],
  [/\bglpat-[A-Za-z0-9_-]{20,}/g, REDACTED],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, REDACTED],
  [/\bAKIA[0-9A-Z]{16}\b/g, REDACTED],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, REDACTED],
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, REDACTED],
  // HTTP credentials: the scheme as HTTP writes it (capitalised), then anything but a lowercase word of prose.
  [
    /\b(Bearer|Basic|Token)(\s+)([A-Za-z0-9._~+/-]{12,}=*)/g,
    (match, scheme = '', space = '', value = '') => (/^[a-z]+$/.test(value) ? match : `${scheme}${space}${REDACTED}`),
  ],
  [STRONG_BARE_PHRASE, maskPhrase],
  // api_key=value, PASSWORD: value, in shell lines, logs, env files and code. A bare value ends at a backslash:
  // in JSON-encoded output `\n` follows it.
  [
    new RegExp(String.raw`${NAME_START}(${SECRET_NAME})(\s*[=:]\s*)("[^"\n]*"|'[^'\n]*'|[^\s"',;\\]+)`, 'gi'),
    ifSecret(1, 3),
  ],
  // "apiKey": "value" and similar inside JSON text.
  [new RegExp(String.raw`"(${SECRET_NAME})"(\s*:\s*)("[^"\n]*")`, 'gi'), ifSecret(1, 3)],
  // user:password@ in a URL (`git clone https://oauth2:<token>@gitlab.example/x.git`, `curl https://u:p@host`).
  [/(?<![a-z0-9+.-])([a-z][a-z0-9+.-]{0,31}:\/\/[^\s/:@]+:)[^\s/@]+@/gi, `$1${REDACTED}@`],
  // mysql -u root -pS3cret: the client takes the password glued to -p.
  [/\b((?:mysql|mysqldump|mysqladmin|mariadb)\b[^\n]*?\s-p)(?=[^\s-])[^\s'"]+/g, `$1${REDACTED}`],
  // --api-key=value and --token=value in command lines.
  [/(?<![A-Za-z0-9_-])--?([A-Za-z0-9-]{0,64}(?:key|token|secret|password)[A-Za-z0-9-]{0,64})=(\S+)/gi, ifSecret(1, 2)],
]

/** An option that takes a secret as its next argument (`--api-key xyz`). */
const SECRET_OPTION = /^--?[A-Za-z0-9-]{0,64}(?:key|token|secret|password)[A-Za-z0-9-]{0,64}$/i

/** Replace every credential-looking part of a string. */
export function redactText(text: string): string {
  let out = text
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = typeof replacement === 'string' ? out.replace(pattern, replacement) : out.replace(pattern, replacement)
  }
  return out
}

type Json = unknown

/** Every string under `value` becomes `REDACTED`; numbers, booleans and null stay. */
function blankStrings(value: Json): Json {
  if (typeof value === 'string') return REDACTED
  if (Array.isArray(value)) return value.map(blankStrings)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, blankStrings(inner)]))
  }
  return value
}

function walk(value: Json, secretField: RegExp, text: (value: string) => string = redactText): Json {
  if (typeof value === 'string') return text(value)
  if (Array.isArray(value)) {
    const out: Json[] = []
    for (let i = 0; i < value.length; i++) {
      const item = value[i]
      const previous = value[i - 1]
      // argv arrays: the argument after `--api-key` is the key.
      out.push(
        typeof previous === 'string' && typeof item === 'string' && SECRET_OPTION.test(previous)
          ? REDACTED
          : walk(item, secretField, text),
      )
    }
    return out
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, Json> = {}
    for (const [key, inner] of Object.entries(value)) {
      out[key] = ENV_FIELD.test(key) || secretField.test(key) ? blankStrings(inner) : walk(inner, secretField, text)
    }
    return out
  }
  return value
}

/** Redact any record read from a project (tasks, questions, state, evidence documents, transcripts). */
export function redactRecord<T>(value: T): T {
  return walk(value, SECRET_FIELD) as T
}

/**
 * `redactRecord` with another mask for the strings that no field name marks as secret. The transcript parsers
 * use it for structured tool arguments, with the mask they were given (added by lane C).
 */
export function redactRecordWith<T>(value: T, text: (value: string) => string): T {
  return walk(value, SECRET_FIELD, text) as T
}

/** Redact `config.json` (stricter: any field whose name mentions a key is secret). */
export function redactConfig<T>(value: T): T {
  return walk(value, CONFIG_SECRET_FIELD) as T
}

/**
 * Redact one journal event. A `human.action` that set configuration keeps the setting's name (`key`) and
 * loses its values (`value`, `before`), which can hold environment values.
 */
export function redactJournalEvent<T extends Record<string, unknown>>(event: T): T {
  const copy: Record<string, unknown> = { ...event }
  if (copy.type === 'human.action' && copy.action === 'config') {
    for (const field of ['value', 'before']) if (field in copy) copy[field] = REDACTED
  }
  return walk(copy, SECRET_FIELD) as T
}
