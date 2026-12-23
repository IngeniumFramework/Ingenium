/** Both middleware behind a listening server, with pooled contexts reused. */
import { createHmac } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ingenium } from 'ingenium'
import { apiKeyMiddleware, clearJwksCache, jwtMiddleware } from '../src/index.ts'

const SECRET = 'a-shared-secret-of-at-least-32-bytes!!'
const enc = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64url')
function token(sub: string): string {
  const input = `${enc({ alg: 'HS256' })}.${enc({ sub, exp: Math.floor(Date.now() / 1000) + 60 })}`
  return `${input}.${createHmac('sha256', SECRET).update(input).digest('base64url')}`
}

type AuthedContext = { jwt?: { payload: { sub: string } }; apiKey?: string }

let url = ''
let close: () => Promise<void>
let idp: Server

beforeAll(async () => {
  idp = createServer((_req, res) => res.writeHead(500).end('internal: db password is hunter2'))
  await new Promise<void>((r) => idp.listen(0, '127.0.0.1', r))
  const app = ingenium()
  app.use('/api', jwtMiddleware({ secret: SECRET, required: false, logger: () => {} }))
  app.use('/api', apiKeyMiddleware({ keys: ['k1'], required: false, query: 'api_key', logger: () => {} }))
  app.use(
    '/jwks',
    jwtMiddleware({
      secret: [],
      jwksUrl: `http://127.0.0.1:${(idp.address() as AddressInfo).port}/`,
      logger: () => {},
    }),
  )
  app.get('/api/me', (ctx) => {
    const { jwt, apiKey } = ctx as unknown as AuthedContext
    return { sub: jwt?.payload.sub ?? null, apiKey: apiKey ?? null }
  })
  app.get('/jwks/me', () => 'unreachable')
  const server = await app.listen(0, '127.0.0.1')
  url = `http://127.0.0.1:${server.port}`
  close = () => server.close({ gracefulTimeoutMs: 50 })
})
afterAll(async () => {
  clearJwksCache()
  await close()
  idp.close()
})

const get = async (path: string, headers: Record<string, string> = {}): Promise<[number, unknown]> => {
  const res = await fetch(url + path, { headers })
  return [res.status, await res.json()]
}

describe('auth over HTTP', () => {
  it('an anonymous request never inherits the previous caller\'s identity', async () => {
    for (let i = 0; i < 5; i++) {
      expect(await get('/api/me', { authorization: `Bearer ${token('alice')}`, 'x-api-key': 'k1' })).toEqual([
        200,
        { sub: 'alice', apiKey: 'k1' },
      ])
      expect(await get('/api/me')).toEqual([200, { sub: null, apiKey: null }])
    }
  })

  it('a bad credential is refused even where credentials are optional', async () => {
    expect((await get('/api/me', { authorization: 'Bearer a.b.c' }))[0]).toBe(401)
    expect((await get('/api/me?api_key=nope'))[0]).toBe(401)
    expect(await get('/api/me?api_key=k1')).toEqual([200, { sub: null, apiKey: 'k1' }])
  })

  it('an identity provider failure looks like any other bad token', async () => {
    const input = `${enc({ alg: 'RS256', kid: 'k' })}.${enc({})}`
    expect(await get('/jwks/me', { authorization: `Bearer ${input}.AAAA` })).toEqual([
      401,
      { error: 'Invalid token', code: 'UNAUTHORIZED' },
    ])
  })
})
