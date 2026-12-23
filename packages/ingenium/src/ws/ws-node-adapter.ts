import { NodeAdapter, type OnServerReady } from '../transport/node.ts'

export type { OnServerReady } from '../transport/node.ts'

/**
 * `NodeAdapter` that hands its `http.Server` to a callback before binding, so
 * WebSocket integrations can attach `'upgrade'` listeners.
 *
 * `enableWebSockets()` does not need this class (it hooks into the app's
 * existing `NodeAdapter`). It is for code that builds its own transport. It
 * extends `NodeAdapter` rather than copying it, so request limits and response
 * handling cannot differ between apps with and without WebSockets.
 */
export class WsNodeAdapter extends NodeAdapter {
  constructor(onServerReady: OnServerReady) {
    super()
    this._onServerReady(onServerReady)
  }
}
