import { describe, expect, it, vi } from 'vitest'
import { PassThrough, Readable } from 'node:stream'
import { nodeReadableToWebStream, waitForFirstByte, webStreamToNodeReadable } from '../src/web-streams.ts'

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 10))

function bridge(source: Readable) {
  const abort = new AbortController()
  const onError = vi.fn()
  return { abort, onError, web: nodeReadableToWebStream(source, { signal: abort.signal, onError }) }
}

describe('nodeReadableToWebStream', () => {
  it('delivers strings and buffers in order', async () => {
    const { web, onError } = bridge(Readable.from(['a', Buffer.from('b'), 'c']))
    expect(await new Response(web).text()).toBe('abc')
    expect(onError).not.toHaveBeenCalled()
  })

  it('destroys the source when the reader cancels', async () => {
    const source = new PassThrough()
    await bridge(source).web.cancel()
    expect(source.destroyed).toBe(true)
  })

  it('destroys the source when the request is aborted before anyone reads', async () => {
    const source = new PassThrough()
    bridge(source).abort.abort()
    expect(source.destroyed).toBe(true)
  })

  it('stops reading while the consumer is behind', async () => {
    let produced = 0
    const source = new Readable({
      read() {
        produced++
        this.push(Buffer.alloc(16_384))
      },
    })
    const { web } = bridge(source)
    await tick()
    expect(produced).toBeLessThan(20)
    await web.cancel()
  })

  it('fails the web stream when the source fails or is cut short', async () => {
    const failing = new PassThrough()
    const a = bridge(failing)
    failing.destroy(new Error('disk gone'))
    await expect(new Response(a.web).text()).rejects.toThrow('disk gone')
    expect(a.onError).toHaveBeenCalledTimes(1)

    const cut = new PassThrough()
    const b = bridge(cut)
    cut.destroy()
    await expect(new Response(b.web).text()).rejects.toThrow('closed before it ended')
  })

  it('rejects chunks that are not bytes', async () => {
    const { web } = bridge(Readable.from([{ a: 1 }]))
    await expect(new Response(web).text()).rejects.toThrow(TypeError)
  })
})

describe('waitForFirstByte', () => {
  const { signal } = new AbortController()

  it('resolves without consuming data', async () => {
    const source = Readable.from([Buffer.from('abc')])
    await waitForFirstByte(source, signal)
    expect(await new Response(bridge(source).web).text()).toBe('abc')
  })

  it('resolves for an empty stream', async () => {
    await waitForFirstByte(Readable.from([]), signal)
  })

  it('rejects when the stream failed, now or earlier', async () => {
    const source = new PassThrough()
    const waiting = waitForFirstByte(source, signal)
    source.destroy(new Error('nope'))
    await expect(waiting).rejects.toThrow('nope')
    await expect(waitForFirstByte(source, signal)).rejects.toThrow('nope')
  })
})

describe('webStreamToNodeReadable', () => {
  it('does not raise an unhandled error when nobody reads a failing upload', async () => {
    let fail = (): void => {}
    webStreamToNodeReadable(
      new ReadableStream<Uint8Array>({
        start(controller) {
          fail = () => controller.error(new Error('client left'))
        },
      }),
    )
    fail()
    await tick()
  })
})
