import { describe, it, expect, afterAll, afterEach, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { ingenium } from '../src/index.ts'
import { openFile, staticMiddleware } from '../src/static/middleware.ts'
import { IngeniumContext } from '../src/context/context.ts'

// `realpath()` says the path is clean, and then the file, or a DIRECTORY above
// it, is swapped for a symlink before the file is opened. O_NOFOLLOW only looks
// at the last path component, so with a directory the open succeeds and the
// bytes come from outside the root.

// The middleware's file system calls, with a hook in front of each, so that a
// test can change the disk at an exact point between two of them.
type Call = 'open' | 'lstat' | 'realpath'
const hooks = vi.hoisted(() => ({
  before: null as null | ((call: 'open' | 'lstat' | 'realpath', target: unknown) => void | Promise<void>),
  after: null as null | ((call: 'open' | 'lstat' | 'realpath', target: unknown) => void),
}))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const wrap = (call: Call) => async (...args: unknown[]): Promise<unknown> => {
    await hooks.before?.(call, args[0])
    try {
      return await (actual[call] as (...a: unknown[]) => Promise<unknown>)(...args)
    } finally {
      hooks.after?.(call, args[0])
    }
  }
  return { ...actual, open: wrap('open'), lstat: wrap('lstat'), realpath: wrap('realpath') }
})

let base = ''
let root = ''
let canSymlink = false
/** Windows lets anyone link a folder (a junction) but not a file. */
let canLinkFiles = false
try {
  // realpath: on macOS the temp folder is itself reached through a symlink.
  // `.native`, as the middleware's own `realpath` is: on Windows the temp
  // folder is spelled with a short name (`RUNNER~1`) that only it expands, and
  // every path the hooks compare has to be in the same spelling.
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ingenium-dir-swap-')))
  root = path.join(base, 'public')
  fs.mkdirSync(path.join(root, 'x'), { recursive: true })
  fs.mkdirSync(path.join(base, 'outside'))
  fs.writeFileSync(path.join(root, 'x', 'secret.txt'), 'inside')
  fs.writeFileSync(path.join(base, 'outside', 'secret.txt'), 'OUTSIDE-SECRET, and longer')
  fs.writeFileSync(path.join(base, 'outside.txt'), 'outside')
  // 'junction': a directory link that Windows lets anyone create.
  fs.symlinkSync(path.join(base, 'outside'), path.join(root, 'parked-link'), 'junction')
  canSymlink = true
  fs.symlinkSync(path.join(base, 'outside.txt'), path.join(base, 'probe-link'))
  canLinkFiles = true
} catch {
  // Skipped below, entirely or only the test that needs a link to a file.
}

/** `/x` is the real folder (clean) or the link to the outside one (swapped). */
const lstatOrNull = (p: string): fs.Stats | null => fs.lstatSync(p, { throwIfNoEntry: false }) ?? null
function swapIn(): void {
  if (lstatOrNull(path.join(root, 'x'))?.isSymbolicLink()) return
  fs.renameSync(path.join(root, 'x'), path.join(root, 'parked-real'))
  fs.renameSync(path.join(root, 'parked-link'), path.join(root, 'x'))
}
/** From any state, including the halfway ones a killed swapper leaves behind. */
function swapBack(): void {
  if (lstatOrNull(path.join(root, 'x'))?.isSymbolicLink()) {
    fs.renameSync(path.join(root, 'x'), path.join(root, 'parked-link'))
  }
  if (lstatOrNull(path.join(root, 'parked-real'))) {
    fs.renameSync(path.join(root, 'parked-real'), path.join(root, 'x'))
  }
}

let swapper: ChildProcess | null = null
afterEach(() => {
  hooks.before = null
  hooks.after = null
  if (canSymlink) swapBack()
})
afterAll(async () => {
  if (swapper && swapper.exitCode === null && swapper.signalCode === null) {
    swapper.kill('SIGKILL')
    await once(swapper, 'exit')
  }
  if (base) fs.rmSync(base, { recursive: true, force: true })
})

/** Run one request through the middleware; any stream it made is read and closed. */
async function request(url: string, method: 'GET' | 'HEAD' = 'GET', headers: Record<string, string> = {}) {
  const ctx = new IngeniumContext()
  ctx.method = method
  ctx.path = url
  ctx.url = url
  ctx.headers = headers
  const next = vi.fn(async () => {})
  await staticMiddleware(root)(ctx, next)
  let body = ''
  if (ctx._body.kind === 'stream') {
    const stream = ctx._body.data
    for await (const chunk of stream) body += String(chunk)
    // Windows will not rename a folder while a file in it is still open.
    if (!stream.closed) await once(stream, 'close')
  }
  return { passedOn: next.mock.calls.length === 1, written: ctx._written, body, headers: { ...ctx._headers } }
}
const REFUSED = { passedOn: true, written: false, body: '', headers: {} }
const file = path.join('x', 'secret.txt')

describe.skipIf(!canSymlink)('security: static, path swapped for a symlink after the check', () => {
  it('serves the file when nothing is swapped', async () => {
    const res = await request('/x/secret.txt')
    expect([res.passedOn, res.body, res.headers['content-length']]).toEqual([false, 'inside', '6'])
  })

  it.skipIf(!canLinkFiles)('the file itself swapped for a link: not followed', async () => {
    const victim = path.join(root, 'swap.txt')
    fs.writeFileSync(victim, 'inside')
    hooks.before = (call, target) => {
      if (call !== 'open' || target !== victim) return
      fs.rmSync(victim)
      fs.symlinkSync(path.join(base, 'outside.txt'), victim)
    }
    expect(await request('/swap.txt')).toEqual(REFUSED)
    fs.rmSync(victim)
  })

  it.each(['GET', 'HEAD'] as const)('%s: a directory swapped for a link and left there', async (method) => {
    hooks.before = (call, target) => {
      if (call === 'open' && target === path.join(root, file)) swapIn()
    }
    expect(await request('/x/secret.txt', method)).toEqual(REFUSED)
  })

  it.each(['GET', 'HEAD'] as const)('%s: a directory swapped for a link and put back right after the open', async (method) => {
    hooks.before = (call, target) => {
      if (call === 'open' && target === path.join(root, file)) swapIn()
    }
    hooks.after = (call, target) => {
      if (call === 'open' && target === path.join(root, file)) swapBack()
    }
    expect(await request('/x/secret.txt', method)).toEqual(REFUSED)
  })

  it('a conditional request does not compare against the outside file', async () => {
    // Its ETag would answer 304 and so confirm a guess of its size and age.
    const outside = fs.statSync(path.join(base, 'outside', 'secret.txt'))
    const etag = `W/"${outside.size.toString(16)}-${Math.floor(outside.mtimeMs).toString(16)}"`
    hooks.before = (call, target) => {
      if (call === 'open' && target === path.join(root, file)) swapIn()
    }
    expect(await request('/x/secret.txt', 'GET', { 'if-none-match': etag })).toEqual(REFUSED)
  })

  // The worst case: the link is there for the open and for `lstat`, the real
  // folder for the `realpath` in between. Every check that asks the PATH is
  // satisfied; only the kernel knows where the open file is. Windows offers no
  // way to ask (see `openFile`), so this is not claimed there.
  it.runIf(process.platform === 'linux' || process.platform === 'darwin').each(['GET', 'HEAD'] as const)(
    '%s: a swap timed to satisfy every check of the path',
    async (method) => {
      const target = path.join(root, file)
      let checks = 0
      let lstatDone: Promise<void> = Promise.resolve()
      let finishLstat = (): void => {}
      hooks.before = async (call, p) => {
        if (p !== target) return
        if (call === 'realpath' && checks++ === 0) return // the check that picks the path
        if (call === 'open') swapIn()
        if (call === 'lstat') {
          swapIn()
          lstatDone = new Promise((resolve) => { finishLstat = resolve })
        }
        if (call === 'realpath') {
          await lstatDone
          swapBack()
        }
      }
      hooks.after = (call, p) => {
        if (call === 'lstat' && p === target) finishLstat()
      }
      expect(await request('/x/secret.txt', method)).toEqual(REFUSED)
    },
  )
})

describe.skipIf(!canSymlink)('static: openFile', () => {
  it('refuses a path that runs through a symlinked directory', async () => {
    swapIn()
    await expect(openFile(path.join(root, file), false)).rejects.toMatchObject({ code: 'ELOOP' })
  })

  it('opens a real path, and any path when symlinks are followed', async () => {
    const real = await openFile(path.join(root, file), false)
    expect(Number(real.stats.size)).toBe(6)
    await real.file.close()
    swapIn()
    const followed = await openFile(path.join(root, file), true)
    expect(Number(followed.stats.size)).toBe(26)
    await followed.file.close()
  })
})

describe.skipIf(!canSymlink || (process.platform !== 'linux' && process.platform !== 'darwin'))(
  'security: static under a continuous swap',
  () => {
    it('never serves, sizes or dates the outside file', async () => {
      const app = ingenium()
      app.use(ingenium.static(root))
      expect((await app.inject({ url: '/x/secret.txt' })).body).toBe('inside')

      // `/x` is in turn the real folder, missing, the link, missing, as fast as
      // the disk allows. The loop ends by itself in case we cannot stop it.
      const script = `const fs=require('fs');const r=${JSON.stringify(root)};const end=Date.now()+20000;
        while(Date.now()<end){try{fs.renameSync(r+'/x',r+'/parked-real');fs.renameSync(r+'/parked-link',r+'/x');
        fs.renameSync(r+'/x',r+'/parked-link');fs.renameSync(r+'/parked-real',r+'/x')}catch{}}`
      swapper = spawn(process.execPath, ['-e', script], { stdio: 'ignore' })
      await once(swapper, 'spawn')

      let leaked = 0
      const statuses = new Set<number>()
      const deadline = Date.now() + 1000
      while (Date.now() < deadline && leaked === 0) {
        const batch = await Promise.all(
          Array.from({ length: 16 }, (_, i) =>
            app.inject({ method: i % 4 === 3 ? 'HEAD' : 'GET', url: '/x/secret.txt' }),
          ),
        )
        for (const res of batch) {
          statuses.add(res.status)
          // The outside file is longer, so its size alone gives it away.
          if (res.body.includes('OUTSIDE') || (res.status === 200 && res.headers['content-length'] !== '6')) leaked++
        }
      }
      swapper.kill('SIGKILL')
      await once(swapper, 'exit')
      expect(leaked).toBe(0)
      expect([...statuses].filter((s) => s !== 200 && s !== 404)).toEqual([])
    }, 15_000)
  },
)
