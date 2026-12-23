import { constants } from 'node:fs'
import { lstat, open, stat, realpath, type FileHandle } from 'node:fs/promises'
import * as path from 'node:path'
import type { Stats } from 'node:fs'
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

function makeEtag(stats: Stats): string {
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

/**
 * Static-file middleware. Serves files from `root`, supporting directory
 * indexes, weak ETags, `If-None-Match`, byte-range requests, and basic
 * dotfile policy. Misses (file not found) call `next()` — they do NOT
 * write 404 themselves, so downstream routes still get a chance.
 *
 * @example
 *   app.use(ingenium.static('./public', { maxAge: 60_000 }))
 *   app.use('/assets', ingenium.static('./public', { prefix: '/assets' }))
 */
export function staticMiddleware(root: string, opts: StaticOptions = {}): IngeniumMiddleware {
  const absRoot = path.resolve(root)
  const indexFile = opts.index === undefined ? DEFAULT_INDEX : opts.index
  const maxAgeMs = opts.maxAge ?? 0
  if (!Number.isFinite(maxAgeMs)) {
    throw new RangeError(`ingenium.static: \`maxAge\` must be a finite number, got ${String(maxAgeMs)}`)
  }
  // Normalized to `/a/b` (or empty) so the boundary check below is exact.
  const prefix = (opts.prefix ?? '').replace(/^\/*(?=.)/, '/').replace(/\/+$/, '')
  // Clamp to 0: a negative `maxAge` would emit `max-age=-N`, which some
  // intermediaries interpret as "cache indefinitely" on a public root.
  const cacheControl = `public, max-age=${Math.max(0, Math.floor(maxAgeMs / 1000))}`
  const extensions = opts.extensions ?? []
  const dotfiles = opts.dotfiles ?? 'ignore'
  const followSymlinks = (opts.symlinks ?? 'deny') === 'allow'

  // Realpath-resolved root, computed once and memoized. Resolving the root too
  // (not just the target) keeps the common "root is itself a symlink" deploy —
  // Capistrano-style `current -> releases/xyz`, or macOS `/var -> /private/var`
  // tmpdirs — working: both sides go through realpath so containment compares
  // like-for-like. Falls back to the lexical root if realpath fails (root not
  // yet created); the lexical confinement check above still applies.
  let realRootCache: string | null = null
  const getRealRoot = async (): Promise<string> => {
    if (realRootCache !== null) return realRootCache
    try {
      realRootCache = await realpath(absRoot)
    } catch {
      realRootCache = absRoot
    }
    return realRootCache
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

    // Try to stat the resolved path. Fall through on ENOENT / not-a-file.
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

    // Symlink confinement: the lexical checks above only see the join, so a
    // symlink INSIDE root pointing OUT of it (joined path stays under root, real
    // bytes live elsewhere) still escapes. Resolve the real target and confirm
    // it stays under the real root. One extra realpath per served file; skipped
    // entirely when `symlinks: 'allow'`. A broken/dangling link → next().
    let servedPath = target
    if (!followSymlinks) {
      let realTarget: string
      try {
        realTarget = await realpath(target)
      } catch {
        return next()
      }
      const realRoot = await getRealRoot()
      if (!isUnderRoot(realRoot, realTarget)) {
        ctx.status(403).text('Forbidden')
        return
      }
      // On a case-insensitive disk (macOS, Windows) `/ADMIN/x` opens the same
      // file as `/admin/x` while route and middleware prefixes compare exactly,
      // so a guard on `/admin` would be skipped. Require the name as stored,
      // which is also what Linux does. Other differences mean a symlink.
      const asked = path.relative(absRoot, target)
      const actual = path.relative(realRoot, realTarget)
      if (asked !== actual && asked.toLowerCase() === actual.toLowerCase()) return next()

      // Open what was checked, not the name that led to it: re-resolving
      // `target` would follow a symlink swapped in since the check.
      servedPath = realTarget
    }

    // ───── Cacheable response headers ─────
    let lastModified = setValidators(ctx, stats)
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
      notModified = etagMatches(ifNoneMatch, makeEtag(stats))
    } else {
      const ifModifiedSince = ctx.headers['if-modified-since']
      if (typeof ifModifiedSince === 'string') {
        const sinceMs = Date.parse(ifModifiedSince)
        // mtime is compared at second-resolution because HTTP-dates have no
        // sub-second precision — Math.floor matches both sides.
        const lastMs = Math.floor(stats.mtimeMs / 1000) * 1000
        if (Number.isFinite(sinceMs) && lastMs <= sinceMs) notModified = true
      }
    }

    if (notModified) {
      // 304 must not have a body.
      writeEmpty(ctx, 304)
      return
    }

    // Open before deciding anything that depends on the size, and take the size
    // from the open handle: the file can be replaced or appended to at any time.
    let file: FileHandle | null = null
    if (ctx.method === 'GET') {
      try {
        file = await openFile(servedPath, followSymlinks)
        const opened = await file.stat()
        if (!opened.isFile()) throw Object.assign(new Error('not a file'), { code: 'ENOENT' })
        stats = opened
        lastModified = setValidators(ctx, opened)
      } catch (err) {
        await file?.close().catch(() => {})
        const code = (err as NodeJS.ErrnoException).code ?? ''
        if (code !== 'EACCES' && code !== 'EPERM' && !MISSING_CODES.has(code)) throw err
        // Neither outcome describes a file, so drop what was said about one.
        discardFileHeaders(ctx, ownCacheControl)
        if (MISSING_CODES.has(code)) return next()
        ctx.status(403).text('Forbidden')
        return
      }
    }

    const size = stats.size
    const rangeHeader = ctx.headers.range
    const range =
      typeof rangeHeader === 'string' && ifRangeAllows(ctx.headers['if-range'], lastModified)
        ? parseRange(rangeHeader, size)
        : null

    if (range === 'invalid') {
      await file?.close()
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
    if (file === null || size === 0) {
      await file?.close()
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

/** Set `ETag` and `Last-Modified`; returns the latter for `If-Range`. */
function setValidators(ctx: IngeniumContext, stats: Stats): string {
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

/**
 * Open for reading. When symlinks are not followed, `servedPath` came from
 * `realpath` and so contains none; `O_NOFOLLOW` makes the open fail if one has
 * been put there since. `O_NONBLOCK` keeps a file swapped for a FIFO from
 * parking a thread-pool thread forever.
 *
 * Windows has neither flag, so there the open file is compared with what the
 * path names now. A swap that is still in place shows up as a link, and one that
 * was already undone as another file.
 */
async function openFile(servedPath: string, followSymlinks: boolean): Promise<FileHandle> {
  let flags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)
  if (!followSymlinks) flags |= constants.O_NOFOLLOW ?? 0
  const file = await open(servedPath, flags)
  if (followSymlinks || constants.O_NOFOLLOW !== undefined) return file
  try {
    // bigint: file ids on Windows do not fit in a double.
    const [opened, named] = await Promise.all([
      file.stat({ bigint: true }),
      lstat(servedPath, { bigint: true }),
    ])
    if (named.isSymbolicLink() || named.ino !== opened.ino || named.dev !== opened.dev) {
      throw Object.assign(new Error('replaced while it was being opened'), { code: 'ELOOP' })
    }
    return file
  } catch (err) {
    await file.close()
    throw err
  }
}
