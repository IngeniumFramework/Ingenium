import { constants } from 'node:fs'
import { lstat, open, readlink, stat, realpath, type FileHandle } from 'node:fs/promises'
import { release } from 'node:os'
import * as path from 'node:path'
import type { BigIntStats, Stats } from 'node:fs'
import type { IngeniumContext } from '../context/context.ts'
import type { IngeniumMiddleware } from '../middleware/types.ts'
import type { StaticOptions } from './types.ts'
import { etagMatches } from '../negotiation/fresh.ts'

/**
 * Extension (lowercase, without dot) → content-type. Covers what a web build
 * or media folder usually contains; the table matters more than it would
 * elsewhere because responses carry `nosniff`, so a wrong type is final.
 * Unknown extensions fall back to `application/octet-stream`.
 *
 * A `Map`, because a lookup of `photo.constructor` in an object would find a
 * function and write it out as the header value.
 */
const MIME_TYPES: ReadonlyMap<string, string> = new Map([
  // Documents and code
  ['html', 'text/html; charset=utf-8'],
  ['htm', 'text/html; charset=utf-8'],
  ['css', 'text/css; charset=utf-8'],
  ['js', 'application/javascript; charset=utf-8'],
  ['mjs', 'application/javascript; charset=utf-8'],
  ['json', 'application/json; charset=utf-8'],
  ['map', 'application/json; charset=utf-8'],
  ['webmanifest', 'application/manifest+json; charset=utf-8'],
  ['txt', 'text/plain; charset=utf-8'],
  ['md', 'text/markdown; charset=utf-8'],
  ['csv', 'text/csv; charset=utf-8'],
  ['xml', 'application/xml; charset=utf-8'],
  ['ics', 'text/calendar; charset=utf-8'],
  ['vtt', 'text/vtt; charset=utf-8'],
  ['pdf', 'application/pdf'],
  ['wasm', 'application/wasm'],
  ['zip', 'application/zip'],
  ['gz', 'application/gzip'],
  // Images
  ['svg', 'image/svg+xml'],
  ['png', 'image/png'],
  ['apng', 'image/apng'],
  ['jpg', 'image/jpeg'],
  ['jpeg', 'image/jpeg'],
  ['gif', 'image/gif'],
  ['webp', 'image/webp'],
  ['avif', 'image/avif'],
  ['bmp', 'image/bmp'],
  ['ico', 'image/x-icon'],
  // Audio and video
  ['mp3', 'audio/mpeg'],
  ['m4a', 'audio/mp4'],
  ['aac', 'audio/aac'],
  ['wav', 'audio/wav'],
  ['ogg', 'audio/ogg'],
  ['flac', 'audio/flac'],
  ['mp4', 'video/mp4'],
  ['webm', 'video/webm'],
  ['mov', 'video/quicktime'],
  // Fonts
  ['woff', 'font/woff'],
  ['woff2', 'font/woff2'],
  ['ttf', 'font/ttf'],
  ['otf', 'font/otf'],
])

const DEFAULT_INDEX = 'index.html'

function mimeFor(file: string): string {
  const ext = path.extname(file).slice(1).toLowerCase()
  return MIME_TYPES.get(ext) ?? 'application/octet-stream'
}

/**
 * Root confinement: `target` must be `absRoot` itself or a descendant of it.
 * Factored out because it must run on the FINAL resolved target — after the
 * `extensions` and `index` retry loops mutate `target` — not just the decoded
 * request path. A user-configurable `index`/`extensions` value containing `..`
 * (or any join that escapes) would otherwise slip past the up-front check.
 */
function isUnderRoot(absRoot: string, target: string): boolean {
  return target === absRoot || target.startsWith(absRoot + path.sep)
}

/**
 * True if any path segment of `target` below `absRoot` begins with a dot.
 * Re-checked on the final target so an `index`/`extensions` value that resolves
 * to a dotfile (e.g. `index: '.env'`) is still subject to the dotfile policy.
 */
function hasDotfileSegment(absRoot: string, target: string): boolean {
  const rel = path.relative(absRoot, target)
  if (rel.length === 0) return false
  return rel.split(/[/\\]/).some((s) => s.length > 0 && s.startsWith('.'))
}

/** What the response says about a file: taken from the open handle, never a path. */
interface FileFacts {
  size: number
  mtimeMs: number
}

function makeEtag(stats: FileFacts): string {
  // Express-style weak etag: W/"<size>-<mtimeMs-as-hex>"
  return `W/"${stats.size.toString(16)}-${Math.floor(stats.mtimeMs).toString(16)}"`
}

/**
 * Parse a `Range: bytes=N-M` header against a known total size.
 * Returns `{ start, end }` (inclusive), `'invalid'` if well-formed but
 * unsatisfiable (caller responds 416), or `null` to serve the full body: no
 * range, several ranges, another unit, or syntax we do not recognise. RFC 9110
 * §14.2 lets a server ignore those, and only digits are accepted because
 * `Number()` would also take `1.5` or `0x10` and pass it on to `fs`.
 */
function parseRange(
  header: string | undefined,
  size: number,
): { start: number; end: number } | 'invalid' | null {
  const match = header === undefined ? null : /^bytes=\s*(\d*)-(\d*)\s*$/i.exec(header)
  if (!match) return null
  const [, first, last] = match as unknown as [string, string, string]
  if (first === '') {
    // Suffix range: bytes=-N → last N bytes
    if (last === '') return null
    if (Number(last) === 0) return 'invalid'
    // An empty file has no last byte to point at; send it whole.
    if (size === 0) return null
    return { start: Math.max(0, size - Number(last)), end: size - 1 }
  }
  const start = Number(first)
  const end = last === '' ? size - 1 : Math.min(Number(last), size - 1)
  if (last !== '' && Number(last) < start) return null
  if (start >= size) return 'invalid'
  return { start, end }
}

/**
 * `If-Range` asks for the partial body only if the file is unchanged, otherwise
 * the whole of it. Ignoring it splices bytes of the new version onto a
 * half-finished download of the old one. The comparison must be strong, so our
 * weak ETags never match and only an exact `Last-Modified` does.
 */
function ifRangeAllows(header: string | string[] | undefined, lastModified: string): boolean {
  return header === undefined || header === lastModified
}

/**
 * @internal Path syntax that means something special to Windows file APIs but
 * not to a URL: `\\` is a separator the prefix checks upstream did not see, and
 * `:` selects a drive or an alternate data stream (`app.env::$DATA`), which
 * reads a file under a name that dodges the dotfile and extension rules.
 */
export function hasWindowsPathSyntax(urlPath: string): boolean {
  return /[\\:]/.test(urlPath)
}

/** Errors that mean "there is no such file", as opposed to "something broke". */
const MISSING_CODES: ReadonlySet<string> = new Set(['ENOENT', 'ENOTDIR', 'ELOOP', 'ENAMETOOLONG'])

const noop = (): void => {}

/** A value of an enumerated option, or a TypeError that names the choices. */
function oneOf<T extends string>(option: string, value: unknown, allowed: readonly T[], fallback: T): T {
  // `null` like `undefined`: that is what `??` did before the check existed.
  if (value === undefined || value === null) return fallback
  if (!(allowed as readonly unknown[]).includes(value)) {
    throw new TypeError(
      `ingenium.static: \`${option}\` must be one of ${allowed.map((a) => `'${a}'`).join(', ')}, got ${shown(value)}`,
    )
  }
  return value as T
}

function shown(value: unknown): string {
  return typeof value === 'string' ? JSON.stringify(value) : String(value)
}

/**
 * Static-file middleware. Serves files from `root`, supporting directory
 * indexes, weak ETags, `If-None-Match`, byte-range requests, and basic
 * dotfile policy. Misses (file not found) call `next()` — they do NOT
 * write 404 themselves, so downstream routes still get a chance.
 *
 * Guards belong on directories, not on single files. One file can be reached
 * under several URLs (`/report` for `report.html` with `extensions`, `/docs/`
 * for `docs/index.html`), so `app.use('/report.html', auth)` protects one
 * spelling only. `app.use('/reports', auth)` covers every file below it,
 * whatever name it is asked for by.
 *
 * @example
 *   app.use(ingenium.static('./public', { maxAge: 60_000 }))
 *   app.use('/assets', ingenium.static('./public', { prefix: '/assets' }))
 */
export function staticMiddleware(root: string, opts: StaticOptions = {}): IngeniumMiddleware {
  const absRoot = path.resolve(root)
  // Every option is checked here, at startup. An unknown value compared with
  // `=== 'deny'` further down would quietly behave as the most permissive one:
  // `dotfiles: 'Deny'` served `.env`.
  const dotfiles = oneOf('dotfiles', opts.dotfiles, ['allow', 'deny', 'ignore'], 'ignore')
  const followSymlinks = oneOf('symlinks', opts.symlinks, ['allow', 'deny'], 'deny') === 'allow'
  const indexOpt: unknown = opts.index
  if (indexOpt !== undefined && indexOpt !== null && indexOpt !== false && typeof indexOpt !== 'string') {
    throw new TypeError(`ingenium.static: \`index\` must be a file name or false, got ${shown(indexOpt)}`)
  }
  const indexFile = opts.index === undefined ? DEFAULT_INDEX : opts.index
  const extensionsOpt: unknown = opts.extensions ?? []
  if (!Array.isArray(extensionsOpt) || extensionsOpt.some((ext) => typeof ext !== 'string')) {
    throw new TypeError(`ingenium.static: \`extensions\` must be an array of strings, got ${shown(extensionsOpt)}`)
  }
  const extensions = extensionsOpt as string[]
  const prefixOpt: unknown = opts.prefix ?? ''
  if (typeof prefixOpt !== 'string') {
    throw new TypeError(`ingenium.static: \`prefix\` must be a string, got ${shown(prefixOpt)}`)
  }
  const maxAgeMs = opts.maxAge ?? 0
  if (!Number.isFinite(maxAgeMs)) {
    throw new RangeError(`ingenium.static: \`maxAge\` must be a finite number, got ${String(maxAgeMs)}`)
  }
  // Normalized to `/a/b` (or empty) so the boundary check below is exact.
  const prefix = prefixOpt.replace(/^\/*(?=.)/, '/').replace(/\/+$/, '')
  // Clamp to 0: a negative `maxAge` would emit `max-age=-N`, which some
  // intermediaries interpret as "cache indefinitely" on a public root.
  const cacheControl = `public, max-age=${Math.max(0, Math.floor(maxAgeMs / 1000))}`

  // Realpath-resolved root, memoized. Resolving the root too (not just the
  // target) keeps the common "root is itself a symlink" deploy —
  // Capistrano-style `current -> releases/xyz`, or macOS `/var -> /private/var`
  // tmpdirs — working: both sides go through realpath so containment compares
  // like-for-like. Falls back to the lexical root if realpath fails (root not
  // yet created); the lexical confinement check above still applies.
  let realRootCache: string | null = null
  const resolveRealRoot = async (): Promise<string> => {
    try {
      return await realpath(absRoot)
    } catch {
      return absRoot
    }
  }
  const fdPaths = new FdPaths()
  const fdPathOf = (file: FileHandle): Promise<string | null> => fdPaths.of(file, realRootCache ?? absRoot)

  /**
   * Where `target` really is, and whether that is under the real root. `null`
   * when it does not exist (a link that leads nowhere).
   */
  const locate = async (
    target: string,
  ): Promise<{ realRoot: string; realTarget: string; inside: boolean } | null> => {
    let realTarget: string
    try {
      realTarget = await realpath(target)
    } catch {
      return null
    }
    let realRoot = (realRootCache ??= await resolveRealRoot())
    let inside = isUnderRoot(realRoot, realTarget)
    if (!inside) {
      // The memoized root may be out of date: a deploy that re-points
      // `current -> releases/N` moves every file out from under the old one,
      // and each of them would look like an escape until the next restart.
      // Look again before concluding that. One more `realpath` on a request
      // that is about to be refused, nothing on the others.
      const fresh = await resolveRealRoot()
      if (fresh !== realRoot && isUnderRoot(fresh, realTarget)) {
        realRoot = realRootCache = fresh
        inside = true
      }
    }
    return { realRoot, realTarget, inside }
  }

  return async (ctx, next) => {
    // Only GET / HEAD make sense for static.
    if (ctx.method !== 'GET' && ctx.method !== 'HEAD') {
      return next()
    }

    // Decode percent-escapes; reject malformed URLs.
    let urlPath: string
    try {
      urlPath = decodeURIComponent(ctx.path)
    } catch {
      ctx.status(400).text('Bad Request')
      return
    }

    // No file name can contain a NUL, so this is only ever a probe.
    if (urlPath.includes('\0')) {
      ctx.status(400).text('Bad Request')
      return
    }

    // Browsers resolve `..` before sending, so a segment that arrives is hand
    // made. Resolving it, even inside root, would serve `/admin/x` for
    // `/public/../admin/x`: a path the guard mounted on `/admin` never saw.
    if (urlPath.split(/[/\\]/).includes('..')) {
      ctx.status(403).text('Forbidden')
      return
    }
    // Same bypass, spelled `/admin%2Fx`. A file name cannot contain a slash, so
    // an encoded one never names a file.
    // `//admin/x` and `/./admin/x` would also be folded into `/admin/x` below.
    if (/\/\.?\//.test(urlPath)) return next()
    if (/%2f/i.test(ctx.path) || (path.sep === '\\' && hasWindowsPathSyntax(urlPath))) {
      return next()
    }

    if (prefix !== '') {
      if (!urlPath.startsWith(prefix)) return next()
      urlPath = urlPath.slice(prefix.length)
      // `/assetsfoo` is not under `/assets`.
      if (urlPath !== '' && urlPath[0] !== '/') return next()
    }

    // Path-traversal protection: resolve, then ensure it stays under root.
    const joined = path.join(absRoot, urlPath)
    const resolved = path.resolve(joined)
    if (!isUnderRoot(absRoot, resolved)) {
      ctx.status(403).text('Forbidden')
      return
    }

    // Dotfile policy: check every segment of the path BELOW root.
    if (hasDotfileSegment(absRoot, resolved)) {
      if (dotfiles === 'deny') {
        ctx.status(403).text('Forbidden')
        return
      }
      if (dotfiles === 'ignore') {
        return next()
      }
      // 'allow' falls through.
    }

    // Find out which file the path names. These `stat` calls only choose a
    // name; nothing they report is sent, because the path can be made to name
    // something else by the time the file is opened.
    let target = resolved
    let stats: Stats | null = null
    try {
      stats = await stat(target)
    } catch {
      stats = null
    }

    // Try `extensions` if the bare path didn't exist.
    if (!stats && extensions.length > 0) {
      for (const ext of extensions) {
        const withExt = `${target}.${ext.replace(/^\./, '')}`
        try {
          const s = await stat(withExt)
          if (s.isFile()) {
            target = withExt
            stats = s
            break
          }
        } catch {
          // try next
        }
      }
    }

    // Directory → optional index file.
    if (stats && stats.isDirectory()) {
      if (!indexFile) return next()
      const idx = path.join(target, indexFile)
      try {
        const s = await stat(idx)
        if (s.isFile()) {
          target = idx
          stats = s
        } else {
          return next()
        }
      } catch {
        return next()
      }
    }

    if (!stats || !stats.isFile()) {
      return next()
    }

    // Re-run confinement + dotfile policy on the FINAL target. The extensions
    // and index retry loops above mutate `target` (appending `.ext` or joining
    // a user-configurable index name), so the up-front checks on `resolved` are
    // not authoritative for what we are about to stream.
    if (!isUnderRoot(absRoot, target)) {
      ctx.status(403).text('Forbidden')
      return
    }
    if (hasDotfileSegment(absRoot, target)) {
      if (dotfiles === 'deny') {
        ctx.status(403).text('Forbidden')
        return
      }
      if (dotfiles === 'ignore') {
        return next()
      }
      // 'allow' falls through.
    }

    let servedPath = target
    if (!followSymlinks) {
      // Everything above looked at the NAME that was asked for. The dotfile
      // policy, and any guard the app mounted on a prefix, are only worth
      // something if that name is also where the bytes are. So the real path
      // below the root must be the requested one, character for character:
      //
      // - a symlink out of the root (`/uploads/x -> /etc/passwd`) is outside;
      // - a symlink within it (`/uploads/a.txt -> ../.env`, or into a folder
      //   guarded as `/admin`) is inside, under another name;
      // - on a case-insensitive disk `/ADMIN/x` opens `/admin/x`, and on
      //   Windows so does the 8.3 alias `/GIT~1/config` for `.git/config`.
      //
      // All of them call `next()`, which is also what Linux does for a name
      // that is not the stored one. A link that leaves the root gets the same
      // answer as one that leads nowhere: 403 for the first and 404 for the
      // second would tell whoever can plant a link which paths exist out
      // there. One extra `realpath` per served file.
      const located = await locate(target)
      if (located === null || !located.inside) return next()
      if (path.relative(absRoot, target) !== path.relative(located.realRoot, located.realTarget)) return next()

      // Open what was checked, not the name that led to it: re-resolving
      // `target` would follow a symlink swapped in since the check.
      servedPath = located.realTarget
    } else if (dotfiles !== 'allow') {
      // Links are followed on purpose, so the names may differ. The dotfile
      // policy still has to hold for the file that is served: an upload named
      // `a.txt` that links to `.env` is `.env`. Below the root every name on
      // the way counts, as it does for the request path. Outside it only the
      // file's own name does: the folders above it were chosen by whoever made
      // the link, and build output often lives under one (`.next/static`).
      // One extra `realpath` per served file, as in the other mode (a 304
      // through `app.inject()`: about 111k per second before, 74k now).
      // `dotfiles: 'allow'` has no policy to apply and skips it.
      const located = await locate(target)
      if (located === null) return next()
      const hidden = located.inside
        ? hasDotfileSegment(located.realRoot, located.realTarget)
        : path.basename(located.realTarget).startsWith('.')
      if (hidden) {
        if (dotfiles === 'deny') {
          ctx.status(403).text('Forbidden')
          return
        }
        return next()
      }
    }

    // What describes the file, and when it is opened, depends on whether the
    // path can be trusted to still name it.
    //
    // Links not followed: it cannot. A `stat` of the path can be made to report
    // on a file outside the root (see `openFile`), and a HEAD or a 304 would
    // publish that file's size and age just as a GET would publish its bytes.
    // So the file is opened FIRST and everything said about it is read from
    // the handle. HEAD and 304 pay an open, an fstat and a close they did not
    // need before: through `app.inject()` on a local disk they drop from about
    // 73k to 41k per second and core. A 200 with a body is unchanged (32k).
    //
    // Links followed: the path is the authority by the caller's own choice, so
    // HEAD and 304 are still answered from `stat` alone, and only a body is
    // read from a handle.
    let file: FileHandle | null = null
    let facts: FileFacts = stats
    if (!followSymlinks) {
      const opened = await tryOpen(servedPath, false, fdPathOf)
      if (opened === 'missing') return next()
      if (opened === 'forbidden') {
        if (!ctx._timedOut) ctx.status(403).text('Forbidden')
        return
      }
      file = opened.file
      facts = factsOf(opened.stats)
      // Timed out while we were on disk: the response is the error boundary's
      // now, and headers about a file would go out with its 503.
      if (ctx._timedOut) {
        await file.close().catch(noop)
        return
      }
    }

    // ───── Cacheable response headers ─────
    let lastModified = setValidators(ctx, facts)
    // A value set upstream wins. It is usually `private, no-store` from an auth
    // guard, and `public` in its place would let a CDN store protected files.
    const ownCacheControl = ctx._headers['cache-control'] === undefined
    if (ownCacheControl) ctx.set('cache-control', cacheControl)
    ctx.set('content-type', mimeFor(target))
    // Static roots commonly serve user-controlled uploads. Without an explicit
    // nosniff, a browser may MIME-sniff e.g. a .txt/.jpg upload as HTML and
    // execute embedded markup → stored XSS. Pin the declared content-type.
    // Force `nosniff` UNLESS the upstream value already carries a `nosniff`
    // token: this preserves a deliberate `nosniff, custom` while still
    // overriding a weaker/empty value (e.g. '' or a typo) that would silently
    // disable sniffing protection on a static response.
    const existingXcto = ctx._headers['x-content-type-options']
    const hasNosniff =
      typeof existingXcto === 'string' &&
      existingXcto.split(',').some((t) => t.trim().toLowerCase() === 'nosniff')
    if (!hasNosniff) {
      ctx.set('x-content-type-options', 'nosniff')
    }
    ctx.set('accept-ranges', 'bytes')

    // Conditional GET via If-None-Match (preferred) or If-Modified-Since
    // (fallback per RFC 7232 §6). If-None-Match wins when both are present.
    const ifNoneMatch = ctx.headers['if-none-match']
    let notModified = false
    if (typeof ifNoneMatch === 'string') {
      notModified = etagMatches(ifNoneMatch, makeEtag(facts))
    } else {
      const ifModifiedSince = ctx.headers['if-modified-since']
      if (typeof ifModifiedSince === 'string') {
        const sinceMs = Date.parse(ifModifiedSince)
        // mtime is compared at second-resolution because HTTP-dates have no
        // sub-second precision — Math.floor matches both sides.
        const lastMs = Math.floor(facts.mtimeMs / 1000) * 1000
        if (Number.isFinite(sinceMs) && lastMs <= sinceMs) notModified = true
      }
    }

    if (notModified) {
      await file?.close().catch(noop)
      // 304 must not have a body.
      writeEmpty(ctx, 304)
      return
    }

    // Links followed and a body to send: open now, before deciding anything that
    // depends on the size, and take the size from the open handle. The file can
    // be replaced or appended to at any time.
    if (file === null && ctx.method === 'GET') {
      const opened = await tryOpen(servedPath, true, fdPathOf)
      if (typeof opened === 'string') {
        // Neither outcome describes a file, so drop what was said about one.
        discardFileHeaders(ctx, ownCacheControl)
        if (opened === 'missing') return next()
        if (!ctx._timedOut) ctx.status(403).text('Forbidden')
        return
      }
      file = opened.file
      if (ctx._timedOut) {
        await file.close().catch(noop)
        return
      }
      facts = factsOf(opened.stats)
      lastModified = setValidators(ctx, facts)
    }

    const size = facts.size
    const rangeHeader = ctx.headers.range
    const range =
      typeof rangeHeader === 'string' && ifRangeAllows(ctx.headers['if-range'], lastModified)
        ? parseRange(rangeHeader, size)
        : null

    if (range === 'invalid') {
      await file?.close().catch(noop)
      // Without this the 416 would go out as `public, max-age=N`, and a shared
      // cache could answer ordinary requests for the file with it.
      discardFileHeaders(ctx, ownCacheControl)
      ctx.set('content-range', `bytes */${size}`)
      writeEmpty(ctx, 416)
      return
    }

    const start = range ? range.start : 0
    const end = range ? range.end : size - 1
    if (range) {
      ctx.status(206)
      ctx.set('content-range', `bytes ${start}-${end}/${size}`)
    }
    ctx.set('content-length', String(end - start + 1))
    if (file === null || ctx.method !== 'GET' || size === 0) {
      await file?.close().catch(noop)
      writeEmpty(ctx, ctx._statusCode)
      return
    }

    // Always bounded by `end`. Reading to end-of-file would send more bytes than
    // Content-Length promised if the file grew (a log being appended to), and on
    // a keep-alive connection the excess is parsed as the next response.
    const stream = file.createReadStream({ start, end })
    ctx.stream(stream)
    // A request that timed out while we were on disk ignores late writes. No one
    // will read this stream then, so release the file descriptor.
    if (ctx._body.kind !== 'stream' || ctx._body.data !== stream) stream.destroy()
  }
}

function factsOf(stats: BigIntStats): FileFacts {
  return { size: Number(stats.size), mtimeMs: Number(stats.mtimeMs) }
}

/** `openFile`, with the two failures that are answers rather than errors. */
async function tryOpen(
  servedPath: string,
  followSymlinks: boolean,
  fdPath: (file: FileHandle) => Promise<string | null>,
): Promise<OpenedFile | 'missing' | 'forbidden'> {
  try {
    return await openFile(servedPath, followSymlinks, fdPath)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? ''
    if (MISSING_CODES.has(code)) return 'missing'
    if (code === 'EACCES' || code === 'EPERM') return 'forbidden'
    throw err
  }
}

/** Set `ETag` and `Last-Modified`; returns the latter for `If-Range`. */
function setValidators(ctx: IngeniumContext, stats: FileFacts): string {
  const lastModified = new Date(stats.mtimeMs).toUTCString()
  ctx.set('etag', makeEtag(stats))
  ctx.set('last-modified', lastModified)
  return lastModified
}

/**
 * Finish a response that has headers but no body.
 *
 * Writes the fields itself, so the late-write guard on `ctx.send()` and the
 * others does not see it: a request that timed out while we were on disk would
 * get its 503 body erased.
 */
function writeEmpty(ctx: IngeniumContext, status: number): void {
  if (ctx._timedOut) return
  ctx.status(status)
  ctx._body = { kind: 'none' }
  ctx._written = true
}

/** Remove the headers that describe a file this response is not going to send. */
function discardFileHeaders(ctx: IngeniumContext, ownCacheControl: boolean): void {
  if (ctx._timedOut) return // the headers are the error response's now
  const kept = Object.create(null) as Record<string, string | string[]>
  for (const name of Object.keys(ctx._headers)) {
    if (!FILE_HEADERS.has(name) || (name === 'cache-control' && !ownCacheControl)) kept[name] = ctx._headers[name]!
  }
  ctx._headers = kept
}

const FILE_HEADERS: ReadonlySet<string> = new Set([
  'etag',
  'last-modified',
  'cache-control',
  'content-type',
  'accept-ranges',
])

// ───── Opening a file that is where its path says ───────────────────────────

/**
 * Darwin's `O_NOFOLLOW_ANY` (macOS 11, Darwin 20): fail if ANY component of the
 * path is a symlink. Node does not list it in `fs.constants` but passes the
 * bit to `open(2)` unchanged. It replaces `O_NOFOLLOW` there; the kernel
 * rejects the two together.
 */
const O_NOFOLLOW_ANY = process.platform === 'darwin' && parseInt(release(), 10) >= 20 ? 0x20000000 : 0

/**
 * Whether this kernel really honours `O_NOFOLLOW_ANY`. An unknown flag is
 * ignored rather than refused, and relying on it then would mean opening with
 * no symlink protection at all. Tried once, on a path that has gone through a
 * symlink on every macOS (`/etc -> private/etc`): only `ELOOP` counts as yes.
 */
let anySymlinkRefused: Promise<boolean> | null = null
function refusesAnySymlink(): Promise<boolean> {
  return (anySymlinkRefused ??= (async () => {
    if (O_NOFOLLOW_ANY === 0) return false
    try {
      await (await open('/etc/hosts', constants.O_RDONLY | O_NOFOLLOW_ANY)).close()
      return false
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ELOOP'
    }
  })())
}

/** @internal An open file and what its handle says about it. */
export interface OpenedFile {
  file: FileHandle
  /** bigint: file ids on Windows do not fit in a double. */
  stats: BigIntStats
}

/**
 * Linux keeps, for every open file, the path it currently has, and shows it as
 * the target of `/proc/self/fd/<n>`. Unlike anything asked of a path, that
 * cannot be raced: it is read from the open file.
 *
 * Trusted only after it has given the right answer for the root, whose path is
 * known. A system where `/proc` is missing or reports something else (some
 * sandboxed runtimes) then falls back to the checks that work everywhere,
 * instead of refusing every file.
 */
class FdPaths {
  /** Never on other platforms. */
  private readonly possible = process.platform === 'linux'
  private reliable = false
  private probedDir: string | null = null
  private probeAgainAt = 0

  /** The kernel's path for `file`, or `null` when it cannot be had. */
  async of(file: FileHandle, realRoot: string): Promise<string | null> {
    if (!this.possible) return null
    // Asked again for a new root (it may be on another file system), and now
    // and then after a failure: the root may have been mid-deploy.
    if (this.probedDir !== realRoot || (!this.reliable && Date.now() >= this.probeAgainAt)) {
      this.reliable = await FdPaths.probe(realRoot)
      this.probedDir = realRoot
      this.probeAgainAt = Date.now() + 30_000
    }
    if (!this.reliable) return null
    try {
      return await readlink(`/proc/self/fd/${file.fd}`)
    } catch {
      return null
    }
  }

  private static async probe(dir: string): Promise<boolean> {
    let handle: FileHandle | null = null
    try {
      handle = await open(dir, constants.O_RDONLY)
      return (await readlink(`/proc/self/fd/${handle.fd}`)) === dir
    } catch {
      return false
    } finally {
      await handle?.close().catch(noop)
    }
  }
}

/**
 * Same file name, as far as a file system that ignores case and Unicode
 * normalization is concerned. On such a mount Linux reports the spelling that
 * was used the FIRST time the file was looked up, so an exact comparison would
 * let one request for `/APP.JS` make `/app.js` unservable.
 */
function sameName(a: string, b: string): boolean {
  return a === b || fold(a) === fold(b)
}
const fold = (s: string): string => s.normalize('NFC').toLowerCase().toUpperCase().toLowerCase()

const noFdPath = (): Promise<string | null> => Promise.resolve(null)

/**
 * @internal Open `servedPath` for reading and return the handle with its stats.
 *
 * When symlinks are not followed, `servedPath` came from `realpath` and so
 * contained none at that moment. It can be given one before the open happens:
 * whoever can write inside the root swaps the file, or a DIRECTORY above it, for
 * a link to somewhere else, and swaps it back afterwards. `O_NOFOLLOW` only
 * refuses a link in the last position, so the open has to be checked, by the
 * strongest means the platform has:
 *
 * - macOS refuses a link anywhere in the path (`O_NOFOLLOW_ANY`), in the
 *   kernel, as part of the open itself. Nothing more is needed.
 * - Linux tells where the open file is (`fdPath`, see `FdPaths`); that must be
 *   `servedPath`. Read from the file, not from the path, so it cannot be raced.
 * - Elsewhere (Windows, or either of the above not being available) only the
 *   path can be asked: it is resolved again and must still be itself, and must
 *   still name the file that was opened (same device and inode). Twice. This
 *   is NOT airtight: each question sees the path at a different instant, so a
 *   swap timed to show the link to the open and to every `lstat`, and the real
 *   directory to every `realpath`, gets through. Measured with this branch
 *   forced on, against a swapper tuned for it: one request in about a
 *   million, where without the check it was one in about 200.
 *
 * A file that is not where its path says is reported as `ELOOP`, which callers
 * treat as "no such file". It may also just have been replaced by a deploy
 * (write new, rename over), so the open is tried once more before giving up.
 *
 * `O_NONBLOCK` keeps a file swapped for a FIFO from parking a thread-pool
 * thread forever.
 */
export async function openFile(
  servedPath: string,
  followSymlinks: boolean,
  fdPath: (file: FileHandle) => Promise<string | null> = noFdPath,
): Promise<OpenedFile> {
  const flags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)
  if (followSymlinks) {
    const file = await open(servedPath, flags)
    return describeOpen(file, file.stat({ bigint: true }))
  }
  const opened =
    (await openInPlace(servedPath, flags, fdPath)) ?? (await openInPlace(servedPath, flags, fdPath))
  if (opened === null) throw Object.assign(new Error('replaced while it was being opened'), { code: 'ELOOP' })
  return opened
}

/** `null` when the file that was opened is not, or no longer, the one at `servedPath`. */
async function openInPlace(
  servedPath: string,
  flags: number,
  fdPath: (file: FileHandle) => Promise<string | null>,
): Promise<OpenedFile | null> {
  const kernelRefusesLinks = await refusesAnySymlink()
  const file = await open(servedPath, flags | (kernelRefusesLinks ? O_NOFOLLOW_ANY : (constants.O_NOFOLLOW ?? 0)))
  let inPlace = kernelRefusesLinks
  const askPath = (): Promise<[BigIntStats, string]> =>
    Promise.all([lstat(servedPath, { bigint: true }), realpath(servedPath)])
  const result = await describeOpen(
    file,
    (async () => {
      if (kernelRefusesLinks) return file.stat({ bigint: true })
      // Together rather than in turn: several thread-pool trips in the time of
      // one. On Linux the path is only asked if the kernel has no answer.
      const [opened, kernelPath, first] = await Promise.all([
        file.stat({ bigint: true }),
        fdPath(file),
        process.platform === 'linux' ? null : askPath(),
      ])
      inPlace =
        kernelPath !== null
          ? sameName(kernelPath, servedPath)
          : stillNames(servedPath, opened, first ?? (await askPath())) &&
            stillNames(servedPath, opened, await askPath())
      return opened
    })(),
  )
  if (inPlace) return result
  await file.close().catch(noop)
  return null
}

/** Does the path, resolved again, still lead to the file that was opened? */
function stillNames(servedPath: string, opened: BigIntStats, [named, real]: [BigIntStats, string]): boolean {
  return !named.isSymbolicLink() && named.ino === opened.ino && named.dev === opened.dev && real === servedPath
}

/** Pair a handle with its stats; close the handle when they cannot be had or it is not a regular file. */
async function describeOpen(file: FileHandle, pending: Promise<BigIntStats>): Promise<OpenedFile> {
  try {
    const stats = await pending
    if (!stats.isFile()) throw Object.assign(new Error('not a file'), { code: 'ENOENT' })
    return { file, stats }
  } catch (err) {
    await file.close().catch(noop)
    throw err
  }
}
