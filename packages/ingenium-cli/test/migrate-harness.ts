// Shared by the `ingenium migrate` tests: copies a fixture app, migrates the
// copy, runs both on real servers and compares what they answer.

import { spawn, type ChildProcess } from 'node:child_process'
import {
  cpSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { request } from 'node:http'
import { createRequire } from 'node:module'
import { createServer, connect } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { migrate, type MigrateResult } from '../src/migrate/index.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
export const REPO = resolve(HERE, '..', '..', '..')
export const FIXTURES = join(HERE, 'fixtures', 'migrate')
const require = createRequire(import.meta.url)
const TSX = pathToFileURL(require.resolve('tsx')).href

export function makeWorkDir(): string {
  return mkdtempSync(join(tmpdir(), 'ingenium-migrate-'))
}

/** A fresh copy of a fixture. Static files get one fixed mtime, since `ETag` and `Last-Modified` are made from it. */
export function copyFixture(name: string, into: string, as: string): string {
  const target = join(into, as)
  cpSync(join(FIXTURES, ...name.split('/')), target, { recursive: true })
  const pin = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) pin(path)
      else utimesSync(path, new Date('2024-01-02T03:04:05Z'), new Date('2024-01-02T03:04:05Z'))
    }
  }
  pin(target)
  return target
}

export function runMigrate(dir: string, write: boolean): Promise<MigrateResult> {
  return migrate(dir, { write, cwd: dir, typescript: undefined, version: '0.0.0' })
}

/** Every file below `dir` with its content, for "nothing was written" checks. */
export function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  const visit = (rel: string): void => {
    for (const entry of readdirSync(join(dir, rel), { withFileTypes: true })) {
      const child = rel === '' ? entry.name : `${rel}/${entry.name}`
      if (entry.isSymbolicLink()) out[child] = '<link>'
      else if (entry.isDirectory()) visit(child)
      else out[child] = `${statSync(join(dir, child)).mtimeMs}:${readFileSync(join(dir, child), 'utf8')}`
    }
  }
  visit('')
  return out
}

/**
 * Makes a copied app runnable from the temp folder: dependencies come from the
 * repository's node_modules, and the Ingenium packages from their sources
 * (they are not built when the tests run), through tsx and tsconfig paths.
 */
export function linkDependencies(dir: string): void {
  symlinkSync(join(REPO, 'node_modules'), join(dir, 'node_modules'), 'junction')
  writeFileSync(
    join(dir, 'tsconfig.run.json'),
    JSON.stringify({
      compilerOptions: {
        allowJs: true,
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        paths: {
          ingenium: [join(REPO, 'packages/ingenium/src/index.ts')],
          'ingenium-compat': [join(REPO, 'packages/ingenium-compat/src/index.ts')],
        },
      },
    }),
  )
}

function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const probe = createServer()
    probe.once('error', fail)
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number }
      probe.close(() => ok(port))
    })
  })
}

export interface RunningApp {
  port: number
  output(): string
  stop(): Promise<void>
}

/** Starts the app's `main` file and resolves once its port accepts connections. */
export async function startApp(dir: string, env: Record<string, string> = {}): Promise<RunningApp> {
  const main = (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { main: string }).main
  const port = await freePort()
  let log = ''
  const child: ChildProcess = spawn(process.execPath, ['--import', TSX, main], {
    cwd: dir,
    env: {
      ...process.env,
      ...env,
      PORT: String(port),
      NODE_ENV: 'production',
      TSX_TSCONFIG_PATH: join(dir, 'tsconfig.run.json'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout!.on('data', (chunk: Buffer) => (log += chunk.toString()))
  child.stderr!.on('data', (chunk: Buffer) => (log += chunk.toString()))
  let exited: number | null | undefined
  const gone = new Promise<void>((done) =>
    child.once('exit', (code) => {
      exited = code
      done()
    }),
  )
  const stop = async (): Promise<void> => {
    if (exited === undefined) child.kill()
    await gone
  }

  const deadline = Date.now() + 20_000
  for (;;) {
    if (exited !== undefined)
      throw new Error(`${main} exited with ${String(exited)} before listening:\n${log}`)
    const open = await new Promise<boolean>((answer) => {
      const socket = connect(port, '127.0.0.1')
      socket.once('connect', () => {
        socket.destroy()
        answer(true)
      })
      socket.once('error', () => answer(false))
    })
    if (open) break
    if (Date.now() > deadline) {
      await stop()
      throw new Error(`${main} did not listen on ${port} in time:\n${log}`)
    }
    await new Promise((wait) => setTimeout(wait, 50))
  }
  return { port, output: () => log, stop }
}

export interface FixtureRequest {
  method?: string
  path: string
  headers?: Record<string, string>
  body?: string
  /** Instead of `body`: a JSON body `{"data":"xxx..."}` with this many x. */
  bodySize?: number
  /**
   * Report codes that account for the difference this request shows. Absent
   * means the two servers must answer the same.
   */
  differs?: string[]
}

export interface Observed {
  status: number
  headers: Record<string, string>
  body: string
}

export function send(port: number, req: FixtureRequest): Promise<Observed> {
  return new Promise((ok, fail) => {
    const headers: Record<string, string> = { ...req.headers }
    const body = req.bodySize === undefined ? req.body : `{"data":"${'x'.repeat(req.bodySize)}"}`
    if (body !== undefined) headers['content-length'] = String(Buffer.byteLength(body))
    const out = request(
      { host: '127.0.0.1', port, method: req.method ?? 'GET', path: req.path, headers, agent: false },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('error', fail)
        res.on('end', () => {
          const seen: Record<string, string> = {}
          for (const [name, value] of Object.entries(res.headers))
            seen[name] = Array.isArray(value) ? value.join('\n') : String(value)
          ok({ status: res.statusCode ?? 0, headers: seen, body: Buffer.concat(chunks).toString('utf8') })
        })
      },
    )
    out.on('error', fail)
    out.end(body)
  })
}

/** The header names of a response exactly as they are on the wire, which `node:http` would lower-case. */
export function rawHeaderNames(port: number, path: string): Promise<string[]> {
  return new Promise((ok, fail) => {
    const socket = connect(port, '127.0.0.1', () => {
      socket.write(`GET ${path} HTTP/1.1\r\nHost: fixture\r\nConnection: close\r\n\r\n`)
    })
    let data = ''
    socket.on('data', (chunk: Buffer) => (data += chunk.toString('latin1')))
    socket.on('error', fail)
    socket.on('close', () => {
      const head = data.slice(0, data.indexOf('\r\n\r\n'))
      ok(
        head
          .split('\r\n')
          .slice(1)
          .map((line) => line.slice(0, line.indexOf(':'))),
      )
    })
  })
}

/** Set per response by Node, not by the app. `Expires` in a cookie is a timestamp of "now plus maxAge". */
const VOLATILE: ReadonlySet<string> = new Set(['date', 'connection', 'keep-alive'])

function stable(name: string, value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  return name === 'set-cookie' ? value.replace(/Expires=[^;\n]+/g, 'Expires=<time>') : value
}

/** The names of everything that differs: `status`, `body`, or a header name. */
export function differences(express: Observed, migrated: Observed): string[] {
  const fields: string[] = []
  if (express.status !== migrated.status) fields.push('status')
  for (const name of new Set([...Object.keys(express.headers), ...Object.keys(migrated.headers)])) {
    if (VOLATILE.has(name)) continue
    if (stable(name, express.headers[name]) !== stable(name, migrated.headers[name])) fields.push(name)
  }
  if (express.body !== migrated.body) fields.push('body')
  return fields.sort()
}

/**
 * Which response fields a report entry may account for. A request that
 * differs has to name entries whose fields cover everything that changed, so
 * an entry cannot be used to wave through a difference it does not describe.
 */
export const EXPLAINS: Readonly<Record<string, readonly string[] | 'response'>> = {
  // Differences
  X_POWERED_BY: ['x-powered-by'],
  ETAG: ['etag', 'status', 'body', 'content-length', 'content-type'],
  REDIRECT_HEAD: ['content-length'],
  REDIRECT_BODY: ['body', 'content-length'],
  ERROR_HEADERS: [
    'status',
    'accept-ranges',
    'cache-control',
    'content-range',
    'content-type',
    'content-length',
    'etag',
    'last-modified',
    'location',
  ],
  CONTENT_TYPE_CHARSET: ['content-type'],
  REQ_IPS: ['body', 'content-length'],
  QUERY_PARSER: ['body', 'content-length'],
  MERGE_PARAMS: ['body', 'content-length'],
  EMPTY_RESPONSE_HEADERS: ['content-length'],
  RESPONSE_FRAMING: ['content-length', 'transfer-encoding'],
  ERROR_BOUNDARY_REPLIES: ['vary', 'content-encoding', 'content-length', 'transfer-encoding'],
  MIDDLEWARE_CAVEAT: 'response',
  RESPONSE_BUFFERED: ['content-length', 'transfer-encoding'],
  ROUTING_SLASHES: 'response',
  BODY_LIMIT: 'response',
  ROUTING_CASE: 'response',
  ROUTE_PRECEDENCE: 'response',
  ROUTE_NEXT: 'response',
  DEFAULT_404: [
    'body',
    'content-length',
    'content-type',
    'content-security-policy',
    'x-content-type-options',
  ],
  METHOD_NOT_ALLOWED: 'response',
  DEFAULT_ERROR: [
    'body',
    'content-length',
    'content-type',
    'content-security-policy',
    'x-content-type-options',
  ],
  // Code that was left as Express code answers with an error until it is ported.
  RES_UNSUPPORTED_MEMBER: 'response',
  REQ_UNSUPPORTED_MEMBER: 'response',
  RES_TYPE_LOOKUP: 'response',
  RES_COOKIE_SIGNED: 'response',
  RES_REDIRECT_BACK: 'response',
  REQ_REWRITE: 'response',
  ROUTER_REQ_URL: 'response',
  NEXT_ROUTE: 'response',
  ENDLESS_RESPONSE: 'response',
  DUPLICATE_ROUTE: 'response',
  MIDDLEWARE_AFTER_ROUTES: 'response',
}

/**
 * The safety rule of the migration for one request: the migrated app may
 * refuse what Express answered, and may never answer what Express refused. A
 * migrated answer that is not an error has to be the answer Express gave.
 */
export function morePermissive(express: Observed, migrated: Observed): string | undefined {
  if (migrated.status >= 400) return undefined
  if (migrated.status === express.status && migrated.body === express.body) return undefined
  return `Express answered ${express.status} ${JSON.stringify(express.body.slice(0, 120))}, the migrated app ${migrated.status} ${JSON.stringify(migrated.body.slice(0, 120))}`
}

/** The codes of the findings a report lists. */
export function reportedCodes(report: string): Set<string> {
  const codes = new Set<string>()
  for (const match of report.matchAll(/^ {2}\S.* {2}([A-Z][A-Z0-9_]+)$/gm)) codes.add(match[1]!)
  return codes
}

/**
 * Checks one request against the rule of the migration: the two servers answer
 * the same, or every field that differs is covered by an entry of the report.
 * Returns a description of the violation, or `undefined`.
 */
export function judge(
  req: FixtureRequest,
  express: Observed,
  migrated: Observed,
  codes: ReadonlySet<string>,
): string | undefined {
  const label = `${req.method ?? 'GET'} ${req.path}`
  let fields = differences(express, migrated)
  // Two differences touch nearly every response. They are waved through
  // wherever the report lists them, and only in the exact form it describes.
  if (
    codes.has('X_POWERED_BY') &&
    express.headers['x-powered-by'] === 'Express' &&
    migrated.headers['x-powered-by'] === undefined
  ) {
    fields = fields.filter((field) => field !== 'x-powered-by')
  }
  if (
    codes.has('ETAG') &&
    /^W\//.test(express.headers['etag'] ?? '') &&
    migrated.headers['etag'] === undefined
  ) {
    fields = fields.filter((field) => field !== 'etag')
  }
  const show = (): string =>
    fields
      .map((field) => {
        const pick = (o: Observed): string =>
          JSON.stringify(
            field === 'status' ? o.status : field === 'body' ? o.body.slice(0, 160) : o.headers[field],
          )
        return `    ${field}: ${pick(express)} -> ${pick(migrated)}`
      })
      .join('\n')

  if (req.differs === undefined) {
    return fields.length === 0
      ? undefined
      : `${label}: answers differ and the request does not expect it\n${show()}`
  }
  if (fields.length === 0)
    return `${label}: marked as differing (${req.differs.join(', ')}) but the answers are the same`
  const unlisted = req.differs.filter((code) => !codes.has(code))
  if (unlisted.length > 0) return `${label}: ${unlisted.join(', ')} not in the report\n${show()}`
  const covered = new Set<string>()
  let everything = false
  for (const code of req.differs) {
    const explains = EXPLAINS[code]
    if (explains === undefined) return `${label}: no rule for what ${code} may explain`
    if (explains === 'response') everything = true
    else for (const field of explains) covered.add(field)
  }
  const uncovered = everything ? [] : fields.filter((field) => !covered.has(field))
  return uncovered.length === 0
    ? undefined
    : `${label}: ${uncovered.join(', ')} differ, which ${req.differs.join(', ')} do not account for\n${show()}`
}
