/** HEAD answers like GET, minus the body, unless the route defines its own. */
import { Readable } from 'node:stream'
import { describe, it, expect } from 'vitest'
import { IngeniumApp } from '../src/app.ts'

describe('HEAD on GET routes', () => {
  it('runs the GET chain and sends no body', async () => {
    const app = new IngeniumApp()
    app.use('/guard', (ctx) => ctx.text('denied', 401))
    app.get('/users/:id', (ctx) => {
      ctx.set('x-id', ctx.params.id!)
      return { id: ctx.params.id }
    })
    app.get('/guard/x', () => 'secret')
    const res = await app.inject({ method: 'HEAD', url: '/users/7' })
    expect([res.status, res.headers['x-id'], res.body]).toEqual([200, '7', ''])
    expect((await app.inject({ method: 'HEAD', url: '/guard/x' })).status).toBe(401)
  })

  it('an explicit HEAD route wins, whichever is registered first', async () => {
    for (const headFirst of [true, false]) {
      const app = new IngeniumApp()
      const head = (): unknown => app.head('/x', (ctx) => ctx.status(299))
      if (headFirst) head()
      app.get('/x', () => 'get')
      if (!headFirst) head()
      expect((await app.inject({ method: 'HEAD', url: '/x' })).status).toBe(299)
    }
  })

  it('stays 405 where there is no GET, and releases an unsent stream', async () => {
    const app = new IngeniumApp()
    const source = Readable.from(['data'])
    app.post('/p', () => 'x')
    app.get('/s', (ctx) => ctx.stream(source))
    expect((await app.inject({ method: 'HEAD', url: '/p' })).status).toBe(405)
    expect((await app.inject({ method: 'HEAD', url: '/s' })).body).toBe('')
    expect(source.destroyed).toBe(true)
  })
})
