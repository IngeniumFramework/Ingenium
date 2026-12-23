// Runs what the scaffolder generates: type-checks each template and drives the
// server over real HTTP, against the core sources in this repo. String matching
// on the templates missed that they called APIs which do not exist.

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { scaffold, type TemplateName } from '../src/scaffold.ts'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const require = createRequire(import.meta.url)
const TSC = join(dirname(require.resolve('typescript/package.json')), 'bin', 'tsc')
// Loaded through --import, not its CLI: that one runs the server in a grandchild
// process, which survives killing the child on Windows.
const NODE_TSX = ['--import', pathToFileURL(require.resolve('tsx')).href, 'src/index.ts']
// bun is optional locally: set BUN_BIN or have it on PATH to run the Bun case.
const BUN = process.env.BUN_BIN ?? 'bun'
const hasBun = spawnSync(BUN, ['--version']).status === 0

let dir: string

async function generate(template: TemplateName): Promise<string> {
  const name = `tpl-${template}`
  const target = join(mkdtempSync(join(dir, 'case-')), name)
  await scaffold(target, template, { projectName: name, ingeniumVersion: '0.0.0' })
  // Resolve the ingenium packages to source; everything else in the generated
  // tsconfig stays in force.
  writeFileSync(
    join(target, 'tsconfig.repo.json'),
    JSON.stringify({
      extends: './tsconfig.json',
      compilerOptions: {
        paths: {
          ingenium: [join(REPO, 'packages/ingenium/src/index.ts')],
          'ingenium-bun': [join(REPO, 'packages/ingenium-bun/src/index.ts')],
        },
        typeRoots: [join(REPO, 'node_modules/@types')],
      },
      include: ['src/**/*.ts'],
    }),
  )
  return target
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'ingenium-templates-'))
})

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

/** Resolves with the base URL once the generated server prints it. */
function waitForUrl(child: ChildProcess): Promise<string> {
  return new Promise((ok, fail) => {
    let out = ''
    const onData = (chunk: Buffer): void => {
      out += chunk.toString()
      const m = /Listening on (http:\/\/localhost:\d+)/.exec(out)
      if (m?.[1] !== undefined) ok(m[1])
    }
    child.stdout?.on('data', onData)
    child.stderr?.on('data', onData)
    child.once('error', fail)
    child.once('exit', (code) => fail(new Error(`server exited with ${code}:\n${out}`)))
  })
}

async function withServer(
  cmd: string,
  args: string[],
  cwd: string,
  fn: (url: string) => Promise<void>,
): Promise<void> {
  const child = spawn(cmd, args, {
    cwd,
    env: { ...process.env, PORT: '0', TSX_TSCONFIG_PATH: 'tsconfig.repo.json' },
  })
  // Subscribed before anything can fail, so a server that already died does not
  // leave the cleanup waiting for an event that has passed.
  const gone = new Promise((r) => child.once('close', r))
  try {
    await fn(await waitForUrl(child))
  } finally {
    child.kill()
    await gone
  }
}

async function exerciseFullTemplate(url: string, hello: string): Promise<void> {
  const root = await fetch(`${url}/`)
  expect([root.status, await root.text()]).toEqual([200, hello])
  expect(await (await fetch(`${url}/users/42`)).json()).toEqual({ id: '42' })
  expect(await (await fetch(`${url}/api/health`)).json()).toEqual({ ok: true })
  expect(await (await fetch(`${url}/api/version`)).json()).toEqual({ version: '0.0.1' })

  const post = (body: string): Promise<Response> =>
    fetch(`${url}/echo`, { method: 'POST', headers: { 'content-type': 'application/json' }, body })
  expect(await (await post('{"a":1}')).json()).toEqual({ youSent: { a: 1 } })

  // The generated error handler must not turn client errors into 500s.
  expect((await post('{bad')).status).toBe(400)
  expect((await fetch(`${url}/nope`)).status).toBe(404)
  expect((await fetch(`${url}/echo`)).status).toBe(405)
}

describe('generated projects', () => {
  it.each<TemplateName>(['default', 'minimal', 'bun'])('%s type-checks', async (template) => {
    const target = await generate(template)
    const res = spawnSync(
      process.execPath,
      [TSC, '-p', 'tsconfig.repo.json', '--pretty', 'false'],
      { cwd: target, encoding: 'utf8' },
    )
    // Core sources are compiled too; only the generated files are judged here.
    const own = res.stdout.split('\n').filter((l) => /^(src[\\/]|error )/.test(l))
    expect(own).toEqual([])
  }, 60_000)

  it('default serves every route its README lists', async () => {
    const target = await generate('default')
    await withServer(
      process.execPath,
      NODE_TSX,
      target,
      (url) => exerciseFullTemplate(url, 'Hello from tpl-default'),
    )
  }, 30_000)

  it('minimal serves its route', async () => {
    const target = await generate('minimal')
    await withServer(
      process.execPath,
      NODE_TSX,
      target,
      async (url) => {
        expect(await (await fetch(url)).text()).toBe('Hello from tpl-minimal')
      },
    )
  }, 30_000)

  it.skipIf(!hasBun)('bun serves the same routes under Bun', async () => {
    const target = await generate('bun')
    await withServer(
      BUN,
      ['--tsconfig-override=tsconfig.repo.json', 'src/index.ts'],
      target,
      (url) => exerciseFullTemplate(url, 'Hello from tpl-bun (Bun)'),
    )
  }, 30_000)
})
