/**
 * AbortSignal.any is not guaranteed in every runtime OpenCode embeds, so keep a
 * small compatible implementation shared by the server and the catalog fetch.
 * Returns the combined signal with a `dispose()` that removes every input
 * listener — needed when the caller finishes without any signal ever aborting
 * (e.g. a successful fetch), where the abort-time cleanup would never run.
 */
export function anySignal(signals: AbortSignal[]): AbortSignal & { dispose: () => void } {
  for (const signal of signals) {
    if (signal.aborted) return Object.assign(AbortSignal.abort(signal.reason), { dispose: () => {} })
  }
  const controller = new AbortController()
  const listeners = signals.map((signal) => {
    const handler = () => controller.abort(signal.reason)
    signal.addEventListener("abort", handler, { once: true })
    return { signal, handler }
  })
  const detachAll = () => {
    for (const { signal, handler } of listeners) signal.removeEventListener("abort", handler)
  }
  // When one signal wins, detach from the others so a long-lived parent does
  // not accumulate listeners across many requests.
  controller.signal.addEventListener("abort", detachAll, { once: true })
  return Object.assign(controller.signal, { dispose: detachAll })
}

/**
 * AbortSignal.timeout is also not guaranteed in every embedded runtime. Prefer
 * the native implementation; fall back to a timer-driven AbortController.
 */
export function timeoutSignal(ms: number): AbortSignal {
  if (typeof AbortSignal.timeout === "function") return AbortSignal.timeout(ms)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), ms)
  // On Node the timer would otherwise hold the process open until it fires.
  // Browsers return a numeric id with no unref — optional call is safe there.
  timer.unref?.()
  controller.signal.addEventListener("abort", () => clearTimeout(timer), { once: true })
  return controller.signal
}

/** AbortSignal.timeout with `cancel()` (clear timer) and `detach()` (drop listeners). */
export function cancellableTimeoutSignal(ms: number): AbortSignal & { cancel(): void; detach(): void } {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), ms)
  timer.unref?.()
  const signal = controller.signal as AbortSignal & { cancel(): void; detach(): void }
  signal.cancel = () => {
    clearTimeout(timer)
    controller.abort(new Error("cancelled"))
  }
  signal.detach = () => clearTimeout(timer)
  return signal
}
