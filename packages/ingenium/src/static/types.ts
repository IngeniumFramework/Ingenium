/**
 * Options for the `ingenium.static` middleware.
 */
export interface StaticOptions {
  /**
   * URL prefix to remove before looking up a file, e.g. `'/assets'` to serve
   * `./public/app.css` at `/assets/app.css`. Requests outside it call `next()`.
   *
   * WHY it is needed: unlike Express, `app.use('/assets', mw)` does not rewrite
   * the path the middleware sees, so without this the file is looked up at
   * `./public/assets/app.css`.
   */
  prefix?: string

  /**
   * The file to serve when a directory is requested. Set to `false` to
   * disable directory-index resolution. Default: `'index.html'`.
   *
   * The index is served AT the directory's URL, with no redirect, so
   * `docs/index.html` answers both `/docs/` and `/docs/index.html`. A guard
   * mounted on one of the two does not cover the other; see `extensions`.
   */
  index?: string | false

  /**
   * `Cache-Control: max-age=<seconds>` to set on served files, in
   * MILLISECONDS (Express convention). Must be finite. Default: `0` (no caching).
   */
  maxAge?: number

  /**
   * Extensions to try (in order) when the requested path doesn't exist.
   * For example, `['html']` lets `/about` resolve to `/about.html`.
   * Default: `[]` (off).
   *
   * This gives one file two URLs, and middleware is matched against the URL:
   * `app.use('/report.html', auth)` does not run for `/report`. Guard the
   * DIRECTORY (`app.use('/reports', auth)`), which covers every name a file in
   * it can be asked for by. A redirect to the canonical name was rejected
   * because it would change URLs that sites already publish.
   */
  extensions?: string[]

  /**
   * How to treat files / directories whose name starts with `.`:
   * - `'allow'`  — serve normally
   * - `'deny'`   — respond with 403
   * - `'ignore'` — call `next()` (let routes 404 it). DEFAULT.
   *
   * Any other value throws a `TypeError` when the middleware is created: a
   * misspelt `'Deny'` used to count as `'allow'`.
   *
   * The policy is about the file that is served, not only the URL. With
   * `symlinks: 'allow'` a link named `a.txt` that leads to `.env` is treated as
   * `.env` (for a target outside the root only the file's own name counts).
   */
  dotfiles?: 'allow' | 'deny' | 'ignore'

  /**
   * How to treat symlinks found below `root` (`root` itself may be one):
   * - `'deny'`  — do not serve through them. The request calls `next()` unless
   *   the real path of the file, below the root, is exactly the path that was
   *   asked for. DEFAULT.
   * - `'allow'` — serve whatever the path leads to, also outside `root`.
   *
   * Any other value throws a `TypeError` when the middleware is created.
   *
   * WHY the default is `'deny'`, and why it covers links that stay INSIDE the
   * root: everything that decides whether a file may be served looks at the
   * URL. A link in an upload folder that points out of the root serves files
   * from elsewhere; one that points at `../.env`, or into a folder the app
   * guards with `app.use('/admin', auth)`, serves a file under a name that
   * neither the dotfile policy nor the guard was asked about. Requiring the
   * name as stored also keeps `/ADMIN/x` from reaching `/admin/x` on a
   * case-insensitive disk.
   *
   * A link that leads out of the root answers like a missing file (not 403), so
   * that planting one does not reveal which paths exist outside.
   *
   * Costs one extra `realpath` per served file. Set `'allow'` if you
   * deliberately link assets into the root and everyone who can write there is
   * trusted.
   */
  symlinks?: 'allow' | 'deny'
}
