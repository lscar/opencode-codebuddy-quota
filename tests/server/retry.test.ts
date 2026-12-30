import { describe, expect, it } from "bun:test"
import { isTransientError, RETRY_BASE_DELAY_MS, RETRY_MAX_ATTEMPTS, withRetry } from "../../src/server/retry"

const delays: number[] = []
const recordSleep = (ms: number) => { delays.push(ms); return Promise.resolve() }

const reset = () => { delays.length = 0 }

describe("isTransientError", () => {
  it("classifies socket resets and gateway 502/503/504 as transient", () => {
    expect(isTransientError(new Error("read ECONNRESET"))).toBe(true)
    expect(isTransientError(new Error("ECONNRESET: The socket connection was closed unexpectedly"))).toBe(true)
    expect(isTransientError(new Error("socket hang up"))).toBe(true)
    expect(isTransientError(new Error("upstream HTTP 502"))).toBe(true)
    expect(isTransientError(new Error("catalog HTTP 503"))).toBe(true)
    expect(isTransientError(new Error("upstream HTTP 504"))).toBe(true)
  })

  it("classifies the proxy's explicit connect-timeout marker as transient", () => {
    const err = new Error("upstream connect timeout") as Error & { connectTimeout?: boolean }
    err.connectTimeout = true
    expect(isTransientError(err)).toBe(true)
    // The plain message without the marker is NOT transient (no regex reliance).
    expect(isTransientError(new Error("upstream connect timeout"))).toBe(false)
  })

  it("never classifies AbortError or TimeoutError by name, whatever the message says", () => {
    const abort = new Error("ECONNRESET") // hostile: message matches the pattern
    abort.name = "AbortError"
    expect(isTransientError(abort)).toBe(false)
    const timeout = new Error("upstream HTTP 502") // hostile: message matches too
    timeout.name = "TimeoutError"
    expect(isTransientError(timeout)).toBe(false)
    // Bun's AbortSignal.timeout reason is a DOMException named TimeoutError.
    const dom = new DOMException("The operation timed out.", "TimeoutError")
    expect(isTransientError(dom)).toBe(false)
  })

  it("does not classify auth, rate-limit, business or abort errors as transient", () => {
    expect(isTransientError(new Error("upstream HTTP 401"))).toBe(false)
    expect(isTransientError(new Error("upstream HTTP 403"))).toBe(false)
    expect(isTransientError(new Error("upstream HTTP 429"))).toBe(false)
    expect(isTransientError(new Error("upstream HTTP 500"))).toBe(false)
    expect(isTransientError(new Error("upstream code 14018: 额度已用尽"))).toBe(false)
    expect(isTransientError(new Error("aborted"))).toBe(false)
  })
})

describe("withRetry", () => {
  it("succeeds on the second attempt after a transient failure with 1s backoff", async () => {
    reset()
    let attempts = 0
    const result = await withRetry(
      async () => {
        attempts++
        if (attempts === 1) throw new Error("upstream HTTP 502")
        return "ok"
      },
      { sleep: recordSleep },
    )
    expect(result).toBe("ok")
    expect(attempts).toBe(2)
    expect(delays).toEqual([RETRY_BASE_DELAY_MS])
  })

  it("makes exactly 4 attempts with 1s, 2s, 4s backoff, then propagates the last error", async () => {
    reset()
    let attempts = 0
    const error = await withRetry(
      async () => {
        attempts++
        throw new Error(`upstream HTTP 50${attempts + 1}`)
      },
      { sleep: recordSleep },
    ).catch((e: unknown) => e)
    expect(RETRY_MAX_ATTEMPTS).toBe(4)
    expect(RETRY_BASE_DELAY_MS).toBe(1000)
    expect(attempts).toBe(RETRY_MAX_ATTEMPTS)
    expect(delays).toEqual([1000, 2000, 4000])
    expect((error as Error).message).toBe("upstream HTTP 505")
  })

  it("retries at most three times after a socket reset", async () => {
    reset()
    let attempts = 0
    await withRetry(
      async () => {
        attempts++
        throw new Error("ECONNRESET: The socket connection was closed unexpectedly")
      },
      { sleep: recordSleep },
    ).catch(() => {})
    expect(attempts).toBe(4)
    expect(delays).toEqual([1000, 2000, 4000])
  })

  it("does not retry a non-transient error", async () => {
    reset()
    let attempts = 0
    await withRetry(
      async () => {
        attempts++
        throw new Error("upstream HTTP 429")
      },
      { sleep: recordSleep },
    ).catch(() => {})
    expect(attempts).toBe(1)
    expect(delays).toEqual([])
  })

  it("stops retrying when the signal is aborted", async () => {
    reset()
    const controller = new AbortController()
    let attempts = 0
    const pending = withRetry(
      async () => {
        attempts++
        controller.abort()
        throw new Error("ECONNRESET")
      },
      { signal: controller.signal, sleep: recordSleep },
    ).catch((e: unknown) => e)
    const error = await pending
    expect(attempts).toBe(1)
    expect(delays).toEqual([])
    expect((error as Error).message).toBe("ECONNRESET")
  })

  it("does not retry when the signal is already aborted before the first attempt", async () => {
    reset()
    const controller = new AbortController()
    controller.abort()
    let attempts = 0
    await withRetry(
      async () => { attempts++ },
      { signal: controller.signal, sleep: recordSleep },
    ).catch(() => {})
    expect(attempts).toBe(0)
    expect(delays).toEqual([])
  })
})
