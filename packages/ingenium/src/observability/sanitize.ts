/**
 * Making client-supplied text safe to put in a log record.
 *
 * Everything a request carries is attacker-controlled: the path, the query, the
 * headers. A log line is trusted by whoever reads it later, so the two rules
 * here are that such text can never start a second line and that credentials
 * never get into the record in the first place.
 */

/** What a redacted value is replaced with. */
export const REDACTED = '[REDACTED]'

/** Appended to a value that was cut. ASCII, so it survives any log pipeline. */
export const TRUNCATED = '...[truncated]'

/**
 * Characters a logged value must not contain verbatim:
 *
 * - C0 controls, DEL and C1 controls: `\n` and `\r` end a line, NEL (U+0085)
 *   does so in some viewers, ESC starts a terminal escape sequence.
 * - U+2028 and U+2029: line separators that `JSON.stringify` leaves alone.
 * - Bidirectional overrides and the BOM: they reorder what a terminal shows,
 *   so a line can read differently from what it contains.
 *
 * `JSON.stringify` already escapes the first group, but a record also goes to
 * loggers that print text, so the value itself is made safe.
 */
const UNSAFE_CHARS = '\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069\\ufeff'
// Two objects: `test()` on a global pattern keeps a position between calls.
const HAS_UNSAFE = new RegExp(`[${UNSAFE_CHARS}]`)
const ALL_UNSAFE = new RegExp(`[${UNSAFE_CHARS}]`, 'g')

function escapeChar(char: string): string {
  return '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0')
}

/**
 * `value` with every unsafe character written as a visible `\uXXXX` and cut to
 * `maxLength` characters. Cut first: the cap bounds the work as well as the
 * size of the record.
 */
export function sanitizeLogValue(value: string, maxLength: number): string {
  const cut = value.length > maxLength
  const text = cut ? value.slice(0, maxLength) : value
  const clean = HAS_UNSAFE.test(text) ? text.replace(ALL_UNSAFE, escapeChar) : text
  return cut ? clean + TRUNCATED : clean
}

/**
 * Names that always hold a credential. The short ones are listed exactly,
 * because as substrings they would match half the dictionary (`key` in
 * `monkey`, `code` in `postcode`).
 */
const SECRET_NAMES: ReadonlySet<string> = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'auth',
  'code',
  'jwt',
  'key',
  'otp',
  'pass',
  'pin',
  'pwd',
  'session',
  'sid',
  'sig',
])

/**
 * Fragments that mark a name as a credential wherever they appear:
 * `access_token`, `x-csrf-token`, `client_secret`, `X-Amz-Signature`,
 * `x-api-key`, `PHPSESSID`. Deliberately broad. Redacting a harmless
 * `token_count` costs a log reader one value; missing `refresh_token` costs
 * an account.
 */
const SECRET_FRAGMENT = /token|secret|passw|credential|signature|sess(?:ion)?[-_]?id|(?:api|access|private)[-_]?key/

/**
 * Build the test for "this header or query parameter holds a secret". `extra`
 * adds exact names (case ignored) to the built-in list; nothing can be taken
 * off it, so opting in to headers can never opt out of redaction.
 */
export function secretNameMatcher(extra: readonly string[]): (name: string) => boolean {
  const names = new Set(SECRET_NAMES)
  for (const name of extra) names.add(name.toLowerCase())
  return (name) => {
    const lower = name.toLowerCase()
    return names.has(lower) || SECRET_FRAGMENT.test(lower)
  }
}

/** A parameter name as the app will read it; the raw text when it cannot be decoded. */
function decodeName(raw: string): string {
  try {
    return decodeURIComponent(raw.replace(/\+/g, ' '))
  } catch {
    return raw
  }
}

/**
 * The query string with the value of every secret parameter replaced.
 *
 * Names are decoded before they are tested, or `to%6Ben=...` would walk past
 * the list. `;` counts as a separator next to `&`: this framework does not
 * split on it, but proxies and other services that see the same URL do, and a
 * token logged here is a token leaked whoever would have parsed it.
 */
export function redactQuery(rawQuery: string, isSecret: (name: string) => boolean): string {
  return rawQuery.replace(/([^&;=]+)=([^&;]*)/g, (pair, name: string) =>
    isSecret(decodeName(name)) ? `${name}=${REDACTED}` : pair,
  )
}
