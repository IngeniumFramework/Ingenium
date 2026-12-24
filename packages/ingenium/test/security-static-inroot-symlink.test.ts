import { describe, it, expect, afterAll } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { ingenium } from '../src/index.ts'
import type { StaticOptions } from '../src/static/types.ts'

// A link INSIDE the root that points at another place inside the root. The
// request path says `/uploads/a.txt`, so neither the dotfile policy nor a guard
// mounted on `/admin` looks at it, while the bytes come from `.env` or from the
// guarded folder.

let base = ''
let root = ''
let canSymlink = false
try {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'ingenium-inroot-link-'))
  root = path.join(base, 'public')
  fs.mkdirSync(path.join(root, 'uploads'), { recursive: true })
  fs.mkdirSync(path.join(root, 'admin'))
  fs.mkdirSync(path.join(root, '.git'))
  fs.writeFileSync(path.join(root, '.env'), 'DB_PASSWORD=hunter2')
  fs.writeFileSync(path.join(root, '.git', 'config'), '[remote]')
  fs.writeFileSync(path.join(root, 'admin', 'report.txt'), 'ADMIN ONLY')
  fs.writeFileSync(path.join(root, 'app.js'), 'app')
  fs.symlinkSync(path.join('..', '.env'), path.join(root, 'uploads', 'a.txt'))
  fs.symlinkSync(path.join('..', '.git'), path.join(root, 'uploads', 'g'))
  fs.symlinkSync(path.join('..', 'admin', 'report.txt'), path.join(root, 'uploads', 'r.txt'))
  fs.symlinkSync('app.js', path.join(root, 'latest.js'))
  canSymlink = true
} catch {
  canSymlink = false // Windows without the privilege to create symlinks
}

afterAll(() => {
  if (base) fs.rmSync(base, { recursive: true, force: true })
})

function appWith(opts?: StaticOptions): ReturnType<typeof ingenium> {
  const app = ingenium()
  app.use('/admin', (ctx) => { ctx.status(401).text('login required') })
  app.use(ingenium.static(root, opts))
  return app
}
const get = async (url: string, opts?: StaticOptions): Promise<[number, string]> => {
  const res = await appWith(opts).inject({ url })
  return [res.status, res.body]
}

describe.skipIf(!canSymlink)('security: static and symlinks that stay inside the root', () => {
  describe.each<NonNullable<StaticOptions['dotfiles']>>(['ignore', 'deny'])("symlinks not followed, dotfiles: '%s'", (dotfiles) => {
    it.each(['/uploads/a.txt', '/uploads/g/config', '/uploads/r.txt', '/latest.js'])(
      '%s is not served',
      async (url) => {
        const [status, body] = await get(url, { dotfiles })
        expect(status).toBe(404)
        expect(body).not.toMatch(/hunter2|remote|ADMIN ONLY|^app$/)
      },
    )
  })

  it('the files themselves are still served under their own names', async () => {
    expect(await get('/app.js')).toEqual([200, 'app'])
    expect((await get('/admin/report.txt'))[0]).toBe(401)
  })

  describe("symlinks: 'allow'", () => {
    it('applies the dotfile policy to where a link leads', async () => {
      expect((await get('/uploads/a.txt', { symlinks: 'allow' }))[0]).toBe(404)
      expect((await get('/uploads/g/config', { symlinks: 'allow' }))[0]).toBe(404)
      expect((await get('/uploads/a.txt', { symlinks: 'allow', dotfiles: 'deny' }))[0]).toBe(403)
      expect((await get('/uploads/g/config', { symlinks: 'allow', dotfiles: 'deny' }))[0]).toBe(403)
    })

    it("serves a linked dotfile only with dotfiles: 'allow'", async () => {
      expect(await get('/uploads/a.txt', { symlinks: 'allow', dotfiles: 'allow' })).toEqual([200, 'DB_PASSWORD=hunter2'])
    })

    it('follows a link to an ordinary file', async () => {
      expect(await get('/latest.js', { symlinks: 'allow' })).toEqual([200, 'app'])
    })
  })
})
