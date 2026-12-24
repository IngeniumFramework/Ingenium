import { describe, expect, it } from 'vitest'
import { MemoryStore } from '../src/session/store-memory.ts'

/**
 * `rename()` awaited between removing the old id and writing the trail to the
 * new one. A `destroy(oldId)` that ran in that gap found neither, and the
 * session lived on under the new id: a lost logout.
 */
describe('session memory store: logout racing regenerate', () => {
  it('a destroy started together with a rename ends the session', async () => {
    const store = new MemoryStore(0)
    for (let i = 0; i < 50; i++) {
      await store.set(`old${i}`, { user: i }, 100)
      const [renamed] = await Promise.all([
        store.rename(`old${i}`, `new${i}`, { user: i }, 100),
        store.destroy(`old${i}`),
      ])
      expect(await store.get(`old${i}`)).toBeNull()
      expect(await store.get(`new${i}`), `renamed=${String(renamed)}`).toBeNull()
    }
  })

  it('a destroy that comes first makes the rename fail', async () => {
    const store = new MemoryStore(0)
    await store.set('old', { user: 1 }, 100)
    const [, renamed] = await Promise.all([store.destroy('old'), store.rename('old', 'new', { user: 1 }, 100)])
    expect(renamed).toBe(false)
    expect(await store.get('new')).toBeNull()
  })
})
