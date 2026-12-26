/**
 * Remove `(regex)` groups from a route pattern. The regex may contain '/',
 * ':' and '*', as in `:file([^/]+)`, so it has to go before the pattern is
 * split into segments. Nested groups and escaped parentheses are skipped.
 */
function stripConstraints(pattern: string): string {
  let out = ''
  let depth = 0
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!
    if (depth > 0 && ch === '\\') {
      i++
      continue
    }
    if (ch === '(') {
      depth++
      continue
    }
    if (ch === ')' && depth > 0) {
      depth--
      continue
    }
    if (depth === 0) out += ch
  }
  return out
}

function encodeSegment(pattern: string, name: string, value: unknown): string {
  if (typeof value !== 'string' && typeof value !== 'number') {
    throw new TypeError(`${pattern}: param '${name}' must be a string or a number`)
  }
  const text = String(value)
  if (text.length === 0) throw new TypeError(`${pattern}: param '${name}' is empty`)
  // `encodeURIComponent` leaves dots alone, and every URL parser removes a
  // '.' or '..' segment before the request is sent: `/users/..` would reach
  // `/` and `/files/../admin` another route entirely. A value from user input
  // must not choose which endpoint the client calls.
  if (text === '.' || text === '..') {
    throw new TypeError(`${pattern}: param '${name}' cannot be '.' or '..'`)
  }
  return encodeURIComponent(text)
}

/**
 * Fill a route pattern with params: `:name`, `:name?`, `:name(regex)` and a
 * trailing `*name`. Reads segments the way the server's router does, where a
 * marker counts only at the start of a segment.
 */
export function buildPath(pattern: string, params: Readonly<Record<string, unknown>> | undefined): string {
  const stripped = stripConstraints(pattern)
  const out: string[] = []
  for (const segment of stripped.split('/')) {
    if (segment.length === 0) continue
    if (segment[0] === ':') {
      const optional = segment.endsWith('?')
      const name = optional ? segment.slice(1, -1) : segment.slice(1)
      const value = params?.[name]
      if (value === undefined || value === null) {
        if (optional) continue
        throw new TypeError(`${pattern}: missing param '${name}'`)
      }
      out.push(encodeSegment(pattern, name, value))
    } else if (segment[0] === '*') {
      const name = segment.slice(1) || 'wildcard'
      const value = params?.[name]
      if (typeof value !== 'string' || value.length === 0) {
        throw new TypeError(`${pattern}: missing param '${name}'`)
      }
      // A wildcard spans segments, so its slashes stay slashes.
      for (const piece of value.split('/')) out.push(encodeSegment(pattern, name, piece))
    } else {
      out.push(segment)
    }
  }
  return `/${out.join('/')}`
}

/** Append a query object: arrays repeat the key, `undefined` and `null` are left out. */
export function buildQuery(query: Readonly<Record<string, unknown>> | undefined): string {
  if (query === undefined || query === null) return ''
  const usp = new URLSearchParams()
  for (const key of Object.keys(query)) {
    const value = query[key]
    if (value === undefined || value === null) continue
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item !== undefined && item !== null) usp.append(key, String(item))
      }
    } else {
      usp.append(key, String(value))
    }
  }
  const text = usp.toString()
  return text.length === 0 ? '' : `?${text}`
}
