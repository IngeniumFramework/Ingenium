/**
 * Decides which scoped middleware (`app.use('/admin', auth)`) applies to a
 * request.
 *
 * Comparing the scope prefix with the route PATTERN is not enough. The route
 * `/:section/users` serves `/admin/users`, and so does `/*`, yet neither
 * pattern starts with `/admin`; skipping the middleware there is an auth
 * bypass. So each (route, prefix) pair is classified once, at compose time,
 * and only the pairs whose answer depends on the request pay for a runtime
 * check.
 */
import { expandOptionalParams, parseParamSegment, splitPattern } from './trie.ts'

interface PrefixSegment {
  /** Case-folded literal, or `null` when the segment is a `:param`. */
  literal: string | null
  /** The literal as written, for comparison with a route pattern. */
  raw: string
  /** Constraint of a `:param(regex)` segment. */
  constraint: RegExp | null
}

/** A scope prefix, parsed once at compose time. */
export interface ScopePrefix {
  segments: PrefixSegment[]
  /** Ends in `*`: matches the segments before it plus anything below. */
  wildcard: boolean
  /** `/a/b` in folded form when every segment is literal, else `null`. */
  literalPath: string | null
}

/**
 * How a scope relates to a route:
 *
 * - `always`: every path the route serves is in scope.
 * - `maybe`: depends on the request path.
 * - `encoded`: only a path with escapes or dot segments can be in scope, e.g.
 *   prefix `/users/:id/admin` against `/users/:id` reached as `/users/7%2Fadmin`.
 * - `dots`: a literal segment in plain spelling rules the scope out, so only a
 *   path that climbs back up (`/public/../admin/x` on `/public/*`) or loses its
 *   first segment to a host name (`//public/admin/x`) can be in scope.
 * - `never`: impossible; the route is fully literal.
 */
export type ScopeRelation = 'always' | 'maybe' | 'encoded' | 'dots' | 'never'

export function parseScopePrefix(prefix: string): ScopePrefix {
  const segments: PrefixSegment[] = []
  let wildcard = false
  for (const seg of splitPattern(prefix)) {
    if (seg.length === 0) continue
    if (seg[0] === '*') {
      wildcard = true
      break
    }
    if (seg[0] === ':') {
      segments.push({ literal: null, raw: seg, constraint: parseParamSegment(seg).constraint })
    } else {
      segments.push({ literal: foldSegment(decodeSegment(seg)), raw: seg, constraint: null })
    }
  }
  const allLiteral = segments.every((s) => s.literal !== null)
  return {
    segments,
    wildcard,
    literalPath: allLiteral ? segments.map((s) => '/' + s.literal!).join('') : null,
  }
}

/**
 * Every prefix that `prefix` stands for, optional params expanded the way they
 * are for routes. The scope covers a request when ANY of them does.
 *
 * A prefix covers everything below it, so `/users/:id?` covers all of `/users`,
 * and `/:lang?` covers the whole app. Express reads them the same way, and the
 * narrower reading would leave the route `/users/:id?` unguarded at `/users`.
 */
export function parseScopePrefixes(prefix: string): ScopePrefix[] {
  const variants = expandOptionalParams(prefix, true).map(parseScopePrefix)
  // `/users/:id` adds nothing next to `/users`.
  const isBelow = (a: ScopePrefix, b: ScopePrefix): boolean =>
    b.segments.length < a.segments.length && b.segments.every((s, i) => s.raw === a.segments[i]!.raw)
  return variants.filter((v) => !variants.some((other) => isBelow(v, other)))
}

/**
 * Reject a prefix that could never match. `*` and `?` mean nothing inside a
 * literal segment, so `app.use('/admin*', auth)` compared requests with the
 * text "admin*" and `auth` silently never ran.
 */
export function assertUsablePrefix(prefix: string): void {
  for (const seg of splitPattern(prefix)) {
    if (seg.length === 0 || seg[0] === '*') continue
    let suspect = seg
    if (seg[0] === ':') {
      try {
        suspect = parseParamSegment(seg).name
      } catch {
        // Text after a constraint group, as in `:id(\\d+)*`: same mistake, and
        // the message below is the one that explains it for a prefix.
        suspect = '*'
      }
    }
    if (!/[*?]/.test(suspect)) continue
    throw new TypeError(
      `Middleware prefix '${prefix}' would never match: '*' and '?' are not supported in '${seg}'. ` +
        `A prefix already covers everything below it, so '/admin' is enough for '/admin/x'.`,
    )
  }
}

/** Classify a route pattern against a scope prefix. Compose-time only. */
export function relateScope(routePath: string, scope: ScopePrefix): ScopeRelation {
  const route = splitPattern(routePath).filter((s) => s.length > 0)
  const wildcardAt = route.findIndex((s) => s[0] === '*')
  if (wildcardAt !== -1) route.length = wildcardAt + 1
  // A literal pattern written with escapes or dot segments has other readings
  // too, so it gets the runtime check that dynamic routes get.
  const irregular = isIrregularPath(routePath)
  const isDynamic = route.some((s) => s[0] === ':' || s[0] === '*') || irregular

  // Whether a request can move a segment to another position without climbing
  // back up. After a param it can: the param may decode to `a/b`. It also can
  // when the pattern itself is written with an escape or a backslash: the route
  // `/admin%2Fx` is matched by exactly that text, which a file system reads as
  // `/admin/x`. Rating that mismatch as `dots` skipped a guard on `/admin`.
  let canShift = irregular
  for (let i = 0; i < scope.segments.length; i++) {
    const want = scope.segments[i]!
    const have = route[i]
    // The route is shorter than the prefix. A param can still stand for
    // several segments once `%2F` is decoded.
    if (have === undefined) return isDynamic ? 'encoded' : 'never'
    if (have[0] === '*') return 'maybe'

    if (have[0] === ':') {
      canShift = true
      if (want.literal !== null) return 'maybe'
      if (want.constraint === null) continue
      const constraint = parseParamSegment(have).constraint
      if (constraint !== null && constraint.source === want.constraint.source) continue
      return 'maybe'
    }

    if (want.literal !== null) {
      // Folded like a request segment is. The router matches the route's own
      // spelling exactly, but the promise is about the prefix: `/admin` covers
      // `/Admin/panel` whichever kind of route serves it.
      if (have === want.raw || foldSegment(decodeSegment(have)) === want.literal) continue
      if (!isDynamic) return 'never'
      return canShift ? 'encoded' : 'dots'
    }
    // Literal route segment under a `:param` prefix segment, e.g. `/users/me`
    // under `/users/:id`. In scope, as in Express: the route is reachable at a
    // path the prefix describes, and a guard that skips it would fail open.
    if (want.constraint === null || want.constraint.test(decodeSegment(have))) continue
    if (!isDynamic) return 'never'
    return canShift ? 'encoded' : 'dots'
  }
  return 'always'
}

/**
 * Anything that lets two spellings name the same resource: escapes, repeated
 * or backward slashes, dot segments, trailing dots, a fragment, non-ASCII.
 * Paths without any of it skip the canonicalization below.
 */
const IRREGULAR_RE = /[%\\#]|\/\/|\/\.|\.\.|\.(?:\/|$)|[^\x21-\x7e]/

export function isIrregularPath(path: string): boolean {
  // 47 is '/'. Transports add a missing one; `inject()` and custom transports
  // may not, and the router does not care either way.
  return path.charCodeAt(0) !== 47 || IRREGULAR_RE.test(path)
}

/** Every reading of a request path that a handler or file system might adopt. */
export interface PathForms {
  /** Raw and percent-decoded, each split into segments. */
  direct: string[][]
  /**
   * Readings that lost leading segments, to `..` or by taking `//pub` for a
   * host name. Only these can put a request in a scope that the literal start
   * of its route rules out (relation `dots`).
   */
  resolved: string[][]
}

/** `http://host/x` and `//host/x`: a URL parser drops everything up to `/x`. */
const AUTHORITY_RE = /^(?:[a-z][a-z0-9+.-]*:)?[/\\]{2,}[^/\\]*/i

export function pathForms(path: string): PathForms {
  // Text to whether getting it removed leading segments (see `PathForms`).
  const texts = new Map<string, boolean>()
  const add = (text: string, resolved: boolean): void => {
    texts.set(text, (texts.get(text) ?? true) && resolved)
  }
  for (const base of new Set([path, stripAuthority(path)])) {
    // The decoded text is what a handler gets in `ctx.params` and may put into
    // another URL, so it needs the URL reading too.
    for (const text of new Set([base, decodeText(base)])) {
      const noHost = base !== path
      add(text, noHost)
      const url = urlReading(text)
      add(url.path, url.resolved || noHost)
      const urlNoHost = stripAuthority(url.path)
      add(urlNoHost, url.resolved || noHost || urlNoHost !== url.path)
    }
  }
  const forms: PathForms = { direct: [], resolved: [] }
  for (const [text, resolved] of texts) addForms(text, forms, resolved)
  return forms
}

function stripAuthority(path: string): string {
  return path.replace(AUTHORITY_RE, '')
}

/**
 * The path a WHATWG URL parser makes of `text`, which is what a gateway handler
 * requests with `fetch(base + ctx.url)`. It differs from a file system's
 * reading: `%2e` counts as a dot, `%2F` does not separate, an empty segment is
 * one that `..` can remove, and everything from `#` on is dropped.
 */
function urlReading(text: string): { path: string; resolved: boolean } {
  let resolved = false
  const stack: string[] = []
  const end = text.search(/[?#]/)
  const segments = (end === -1 ? text : text.slice(0, end)).replace(/[\t\n\r]/g, '').split(/[/\\]/)
  for (let i = segments[0] === '' ? 1 : 0; i < segments.length; i++) {
    const dots = segments[i]!.length <= 6 ? segments[i]!.replace(/%2e/gi, '.') : ''
    if (dots === '.' || dots === '..') {
      resolved = true
      if (dots === '..') stack.pop()
    } else {
      stack.push(segments[i]!)
    }
  }
  return { path: '/' + stack.join('/'), resolved }
}

function addForms(path: string, forms: PathForms, alreadyResolved: boolean): void {
  const decoded = decodeText(path)
  for (const text of new Set([path, decoded])) {
    // A backslash separates segments for Windows file APIs and URL parsers, but
    // is an ordinary character in a POSIX file name. That matters once `..`
    // removes the segment it is in: `/x\\y/../admin` is `/admin` on Linux.
    const readings = [text.split(/\/+/)]
    if (text.indexOf('\\') !== -1) readings.push(text.split(/[/\\]+/))
    // The router's own reading: split first, then decode each segment, so an
    // escaped slash stays inside its segment. It is what a handler receives in
    // `ctx.params`. Without it `/e%2Fn/%61dmin` reached the route `/:lang/:page`
    // as page `admin`, past a guard on `/:lang/admin`: neither the raw text nor
    // the fully decoded one has `admin` in second place.
    if (text === path && decoded !== path) readings.push(path.split(/\/+/).map(decodeSegment))
    for (const segments of readings) {
      ;(alreadyResolved ? forms.resolved : forms.direct).push(segments.filter((s) => s.length > 0))
      if (segments.some((s) => s === '.' || s === '..')) {
        const stack: string[] = []
        for (const s of segments) {
          if (s === '' || s === '.') continue
          if (s === '..') stack.pop()
          else stack.push(s)
        }
        forms.resolved.push(stack)
      }
    }
  }
}

/**
 * Decoded per segment, like the trie does for params: one malformed escape must
 * not switch decoding off for the rest of the path.
 */
function decodeText(path: string): string {
  return path.indexOf('%') === -1 ? path : path.replace(/[^/\\]+/g, decodeSegment)
}

/** Check a path that `isIrregularPath` rejected; `lowerPath` is `path.toLowerCase()`. */
export function regularPathInScope(path: string, lowerPath: string, scope: ScopePrefix): boolean {
  if (scope.literalPath !== null) return pathStartsWith(lowerPath, scope.literalPath)
  return segmentsInScope(path.split('/').filter((s) => s.length > 0), scope)
}

/** Check an irregular path: in scope when ANY reading of it is. */
export function irregularPathInScope(
  forms: PathForms,
  scope: ScopePrefix,
  relation: 'maybe' | 'encoded' | 'dots',
): boolean {
  if (relation !== 'dots' && forms.direct.some((s) => segmentsInScope(s, scope))) return true
  return forms.resolved.some((s) => segmentsInScope(s, scope))
}

function segmentsInScope(segments: string[], scope: ScopePrefix): boolean {
  if (segments.length < scope.segments.length) return false
  for (let i = 0; i < scope.segments.length; i++) {
    const want = scope.segments[i]!
    const have = segments[i]!
    if (want.literal !== null) {
      if (want.literal !== foldSegment(have)) return false
    } else if (want.constraint !== null && !want.constraint.test(have)) {
      return false
    }
  }
  return true
}

/**
 * Case-insensitive on purpose. Routes stay case-sensitive, but the default
 * file systems of macOS and Windows are not, so `/ADMIN/report.pdf` opens the
 * file that `app.use('/admin', auth)` was meant to protect. NFC and the case
 * round trip cover what those file systems also treat as equal: composed and
 * decomposed accents, `ſ` and `s`, and `ẞ`, `ß` and `ss`. It starts with
 * lower case because `ẞ` has no other upper case form. Trailing dots and spaces are
 * dropped because Windows ignores them.
 */
function foldSegment(segment: string): string {
  // A loop, not `/[. ]+$/`: that regex is quadratic on long runs of dots.
  let end = segment.length
  while (end > 0 && (segment[end - 1] === '.' || segment[end - 1] === ' ')) end--
  const trimmed = end === 0 ? segment : segment.slice(0, end)
  return trimmed.normalize('NFC').toLowerCase().toUpperCase().toLowerCase()
}

function decodeSegment(segment: string): string {
  if (segment.indexOf('%') === -1) return segment
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

/** Prefix test that respects segment boundaries: `/api` must not match `/apiary`. */
export function pathStartsWith(path: string, prefix: string): boolean {
  if (prefix === '') return true
  if (!path.startsWith(prefix)) return false
  const after = path.charCodeAt(prefix.length)
  return Number.isNaN(after) || after === 47 // '/'
}
