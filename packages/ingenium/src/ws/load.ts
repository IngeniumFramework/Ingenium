import { describeError, warnSafely } from '../util/warn.ts'

export type WsModule = typeof import('ws')

function isNotInstalled(err: unknown): boolean {
  const code = (err as { code?: unknown } | null | undefined)?.code
  return code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND'
}

/**
 * Build a function that loads the optional `ws` package and remembers the result.
 *
 * The load used to start with the first upgrade request, which is the worst
 * moment for it: a process that has run out of file descriptors under a flood
 * of connections cannot read the package, and Node 20 and 22 remember a failed
 * `import()` for the life of the process (22 even resolves the next one, with
 * an empty namespace). WebSockets then stayed broken until a restart, and the
 * log blamed a package that was installed. The registrar therefore loads it
 * when it is attached to a server, before that server accepts connections.
 *
 * One promise, so that a burst of upgrades shares one attempt. A failure other
 * than "not installed" is forgotten and tried again by the next caller: that
 * works from Node 24 on, and on older versions it at least reports the real
 * reason. Each kind of failure is reported once, because how often a load is
 * retried is up to the clients.
 */
export function createWsLoader(importWs: () => Promise<WsModule>): () => Promise<WsModule> {
  let loading: Promise<WsModule> | null = null
  const reported = new Set<string>()

  const attempt = async (): Promise<WsModule> => {
    try {
      const loaded = await importWs()
      if (typeof loaded.WebSocketServer !== 'function') {
        throw new Error('the module is incomplete, as after an earlier attempt that failed')
      }
      return loaded
    } catch (err) {
      const missing = isNotInstalled(err)
      const code = (err as { code?: unknown } | null | undefined)?.code
      const kind = typeof code === 'string' ? code : describeError(err)
      if (!reported.has(kind)) {
        reported.add(kind)
        warnSafely(
          missing
            ? 'ingenium: app.ws() was called but the `ws` package is not installed. ' +
                'Install it with `npm install ws` (and `@types/ws` for TypeScript).'
            : `ingenium.ws: the \`ws\` package could not be loaded: ${describeError(err)}`,
        )
      }
      throw err
    }
  }

  return () => {
    if (loading !== null) return loading
    const current = attempt()
    loading = current
    // "Not installed" does not change while the process runs; the rest may.
    current.catch((err: unknown) => {
      if (!isNotInstalled(err)) loading = null
    })
    return current
  }
}

/** The loader every registrar shares: the package is loaded once per process. */
export const loadWs = createWsLoader(() => import('ws'))
