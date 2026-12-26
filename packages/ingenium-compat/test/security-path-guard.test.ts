/**
 * A security note, pinned from both sides.
 *
 * The router treats `//admin/secret` and `/admin/secret//` as `/admin/secret`.
 * `req.path` and `req.url` in a wrapped middleware show what the client sent.
 * So a wrapped guard that decides by reading the path can be walked around,
 * and the same guard mounted on a prefix cannot: the framework matches a
 * prefix in every spelling. See "Guards that read the path" in
 * docs/express-middleware-support.md.
 */
import { describe, expect, it } from 'vitest'
import { expressCompat, type ExpressMiddleware } from '../src/index.ts'
import { boot, send } from './harness.ts'

const deny: ExpressMiddleware = (_req, res) => res.status(401).end('denied')
/** Three ways an Express guard reads the path. */
const readingThePath: Array<[string, ExpressMiddleware]> = [
  ["req.path.startsWith('/admin')", (req, res, next) => (req.path.startsWith('/admin') ? deny(req, res, next) : next())],
  ['a pattern on req.url', (req, res, next) => (/^\/admin(\/|$)/.test(req.url) ? deny(req, res, next) : next())],
  [
    'a list of protected paths',
    (req, res, next) => (['/admin/secret'].includes(req.originalUrl.split('?')[0]) ? deny(req, res, next) : next()),
  ],
]
/** Spellings of `/admin/secret` that the router serves as that route. */
const spellings = ['/admin/secret', '//admin/secret', '///admin/secret', '//admin/secret?x=1', '/admin//secret', '/admin/secret//']

describe('a wrapped guard and the spellings of a path', () => {
  it.each(readingThePath)('caveat: a global guard that reads the path (%s) is bypassed', async (_name, guard) => {
    const port = await boot((app) => {
      app.use(expressCompat(guard))
      app.get('/admin/secret', () => 'ADMIN DATA')
    })
    const reached: string[] = []
    for (const path of spellings) {
      const reply = await send(port, path)
      if (reply.body.toString() === 'ADMIN DATA') reached.push(path)
    }
    // The plain spelling is refused. If this list ever becomes empty the
    // framework has changed and the note in the docs can go.
    expect(reached).not.toContain('/admin/secret')
    expect(reached).toEqual(expect.arrayContaining(['//admin/secret', '///admin/secret', '//admin/secret?x=1']))
  })

  it('the same guard mounted on the prefix holds for every one of those requests', async () => {
    const port = await boot((app) => {
      app.use('/admin', expressCompat(deny))
      app.get('/admin/secret', () => 'ADMIN DATA')
      app.get('/public', () => 'public')
    })
    for (const path of [...spellings, '/%61dmin/secret', '/ADMIN/secret', '/./admin/secret', '/x/../admin/secret']) {
      const reply = await send(port, path)
      expect([path, reply.status, reply.body.toString()]).toEqual([path, 401, 'denied'])
    }
    expect((await send(port, '/public')).body.toString()).toBe('public')
  })
})
