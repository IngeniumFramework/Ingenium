/**
 * Split a route pattern into segments exactly as the server's router does
 * (`splitPattern` in `router/trie.ts`; a test holds the two together). A
 * constraint may contain '/', and inside it an escape, a character class and
 * nested groups each change what the next ')' means. A simpler scan read
 * `:tag([(a-z]+)/purge` as one segment and called another endpoint.
 *
 * A copy and not an import: the router module is not written for browsers.
 */
export function splitPattern(path: string): string[] {
  const out: string[] = []
  let depth = 0
  let inClass = false
  let current = ''
  for (let i = 0; i < path.length; i++) {
    const c = path[i]!
    // Only a param segment can open a group: '(' elsewhere is literal text.
    if (depth === 0) {
      if (c === '/') {
        out.push(current)
        current = ''
        continue
      }
      if (c === '(' && current[0] === ':') depth = 1
    } else if (c === '\\') {
      current += c + (path[++i] ?? '')
      continue
    } else if (inClass) {
      if (c === ']') inClass = false
    } else if (c === '[') {
      inClass = true
    } else if (c === '(') {
      depth++
    } else if (c === ')') {
      depth--
    }
    current += c
  }
  // An unbalanced group is not a group: the router falls back to a plain split.
  if (depth !== 0) return path.split('/')
  out.push(current)
  return out
}

/** The name of a `:param` segment, as the router's `parseParamSegment` reads it. */
function paramName(pattern: string, segment: string): { name: string; optional: boolean } {
  let body = segment.slice(1)
  const optional = body.endsWith('?')
  if (optional) body = body.slice(0, -1)
  const open = body.indexOf('(')
  if (open !== -1 && body.endsWith(')')) return { name: body.slice(0, open), optional }
  if (open !== -1 || body.includes(')')) {
    // The server refuses to register this pattern, so there is no route to call.
    throw new TypeError(`${pattern}: a constraint must be the last thing in its segment`)
  }
  return { name: body, optional }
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
  const out: string[] = []
  for (const segment of splitPattern(pattern)) {
    if (segment.length === 0) continue
    if (segment[0] === ':') {
      const { name, optional } = paramName(pattern, segment)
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
