/**
 * Short exponential backoff for transient upstream failures. Only wrap requests
 * whose side effects are acceptable to repeat, or where the gateway rejected
 * the call before accepting it.
 *
 * Note: the chat-proxy path retries ECONNRESET that occurs after the request
 * was sent but before headers arrived; the upstream may already have started
 * generating (and billing) that completion. This tiny double-billing risk was
 * explicitly accepted (plan A).
 */
export const RETRY_MAX_ATTEMPTS = 3
export const RETRY_BASE_DELAY_MS = 200

const TRANSIENT_PATTERN =
  /ECONNRESET|socket hang up|UND_ERR_SOCKET|EPIPE|ETIMEDOUT|ECONNREFUSED|(?:upstream|catalog)? HTTP 50[234]/i

/** True for network resets and gateway 502/503/504; never for auth, 429 or business errors. */
export function isTransientError(error: unknown): boolean {
  // Aborts are cancellations, never retryable — classify by name, not message,
  // so wording changes in runtime reasons cannot flip the verdict.
  const name = (error as Error)?.name
  if (name === "AbortError" || name === "TimeoutError") return false
  if ((error as Error & { connectTimeout?: boolean })?.connectTimeout === true) return true
  const message = String((error as Error)?.message ?? error)
  return TRANSIENT_PATTERN.test(message)
}

export interface RetryOptions {
  signal?: AbortSignal
  sleep?: (ms: number) => Promise<void>
}

/** Up to 3 attempts (1 initial + 2 retries), 200ms then 400ms backoff. */
export async function withRetry<T>(fn: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  for (let attempt = 1; ; attempt++) {
    if (opts.signal?.aborted) throw opts.signal.reason ?? new Error("aborted")
    try {
      return await fn()
    } catch (error) {
      if (attempt >= RETRY_MAX_ATTEMPTS || !isTransientError(error) || opts.signal?.aborted) throw error
      await sleep(RETRY_BASE_DELAY_MS * 2 ** (attempt - 1))
    }
  }
}
