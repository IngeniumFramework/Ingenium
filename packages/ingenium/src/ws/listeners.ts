import type { WebSocket as WsWebSocket } from 'ws'

type Listener = (this: unknown, ...args: unknown[]) => unknown
/** A wrapper as `EventEmitter` knows them from `once()`: `listener` is the function the caller passed. */
type Guarded = Listener & { listener: Listener }
type Adder = (this: WsWebSocket, event: string | symbol, listener: Listener) => WsWebSocket

/**
 * Route whatever the handler's event listeners throw, or reject with, to `fail`.
 *
 * A handler does its work in listeners (`sock.on('message', ...)`), and those run
 * from inside `ws` long after the handler returned. An exception there was an
 * uncaught exception of the process, so one frame that `JSON.parse` could not
 * read took every other connection down with it; an `async` listener did the
 * same through an unhandled rejection.
 *
 * Only this one socket is changed, by giving it its own versions of the methods
 * that add listeners. Patching `WebSocket.prototype` would also change the
 * sockets of other libraries that use `ws` in the same process (socket.io).
 *
 * Every wrapper carries the original as `.listener`, the convention Node itself
 * uses for `once()`. `off()`, `listeners()` and `listenerCount()` look through
 * it, so they keep working with the functions the handler knows, and so does the
 * `addEventListener`/`onmessage` flavour that `ws` builds on top of them. For the
 * same reason `once` is not passed on to Node's own: its wrapper around ours
 * would hide the original one level too deep for `off()` to find.
 */
export function guardListeners(socket: WsWebSocket, fail: (what: string, err: unknown) => void): void {
  const guard = (event: string | symbol, listener: Listener, once: boolean): Guarded => {
    const guarded = function (this: unknown, ...args: unknown[]): void {
      if (once) socket.removeListener(event, guarded)
      try {
        const result = listener.apply(this, args)
        if (result !== null && typeof result === 'object' && typeof (result as PromiseLike<unknown>).then === 'function') {
          ;(result as PromiseLike<unknown>).then(undefined, (err: unknown) =>
            fail(`"${String(event)}" listener rejected`, err),
          )
        }
      } catch (err) {
        fail(`"${String(event)}" listener threw`, err)
      }
    } as Guarded
    guarded.listener = listener
    return guarded
  }

  // Read from the prototype before any of them is shadowed.
  const { on, prependListener } = socket as unknown as Record<string, Adder>
  const adder = (add: Adder, once: boolean): Adder =>
    function (event, listener) {
      // Not a function: let the emitter raise its usual TypeError.
      return add.call(this, event, typeof listener === 'function' ? guard(event, listener, once) : listener)
    }
  const own: Record<string, Adder> = {
    on: adder(on as Adder, false),
    addListener: adder(on as Adder, false),
    prependListener: adder(prependListener as Adder, false),
    once: adder(on as Adder, true),
    prependOnceListener: adder(prependListener as Adder, true),
  }
  for (const name in own) {
    // Not enumerable, so the socket still prints and spreads as it did.
    Object.defineProperty(socket, name, { value: own[name], writable: true, configurable: true })
  }
}
