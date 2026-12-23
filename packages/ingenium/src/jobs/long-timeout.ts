/**
 * Largest delay `setTimeout` honours. Node stores the delay in a signed 32-bit
 * integer; anything above this is replaced with 1 ms, which turns "run in 30
 * days" into a busy loop.
 */
export const MAX_TIMEOUT_MS = 2_147_483_647

/** Handle returned by {@link setLongTimeout}. */
export interface LongTimeout {
  /** Cancel the timer. Idempotent, and safe to call after it has fired. */
  clear(): void
}

/**
 * `setTimeout` for a wall-clock deadline that may be further away than Node's
 * ~24.8 day limit. Waits in hops of at most `maxHopMs` and re-reads the clock
 * after each one, so `fn` never runs before `Date.now() >= dueAt` even when the
 * delay overflows, the timer fires a millisecond early, or the system clock is
 * stepped (NTP, laptop sleep) while we wait.
 *
 * Every timer is `unref()`'d: a pending wake must not keep a process alive.
 */
export function setLongTimeout(
  fn: () => void,
  dueAt: number,
  maxHopMs: number = MAX_TIMEOUT_MS,
): LongTimeout {
  let timer: NodeJS.Timeout | null = null
  let cleared = false

  const arm = (): void => {
    const delay = Math.min(maxHopMs, Math.max(1, dueAt - Date.now()))
    timer = setTimeout(() => {
      timer = null
      if (cleared) return
      if (Date.now() >= dueAt) fn()
      else arm()
    }, delay)
    timer.unref?.()
  }
  arm()

  return {
    clear(): void {
      cleared = true
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
    },
  }
}
