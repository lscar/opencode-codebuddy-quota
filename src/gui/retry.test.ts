import { describe, expect, it } from "bun:test"
import { createQuotaStore, type Timers } from "./store"

class FakeTimers implements Timers {
  private seq = 0
  private timeouts = new Map<unknown, { fn: () => void; at: number }>()
  private intervals = new Map<unknown, { fn: () => void; delay: number }>()
  private clock = 0
  readonly timeoutDelays: number[] = []
  readonly intervalDelays: number[] = []
  clearTimeoutCount = 0
  clearIntervalCount = 0

  setTimeout = (fn: () => void, ms: number): unknown => {
    const id = ++this.seq
    this.timeoutDelays.push(ms)
    this.timeouts.set(id, { fn, at: this.clock + ms })
    return id
  }
  clearTimeout = (id: unknown): void => {
    this.clearTimeoutCount += 1
    this.timeouts.delete(id)
  }
  setInterval = (fn: () => void, ms: number): unknown => {
    const id = ++this.seq
    this.intervals.set(id, { fn, delay: ms })
    this.intervalDelays.push(ms)
    return id
  }
  clearInterval = (id: unknown): void => {
    if (this.intervals.has(id)) this.clearIntervalCount += 1
    this.intervals.delete(id)
  }
  now = (): number => this.clock
  advance(ms: number): void {
    const target = this.clock + ms
    while (true) {
      let nextId: unknown = null
      let nextAt = Infinity
      for (const [id, t] of this.timeouts) {
        if (t.at <= target && t.at < nextAt) {
          nextAt = t.at
          nextId = id
        }
      }
      if (nextId === null) break
      const t = this.timeouts.get(nextId)!
      this.timeouts.delete(nextId)
      this.clock = nextAt
      t.fn()
    }
    this.clock = target
  }
}

const flush = () => new Promise<void>((r) => setTimeout(r, 0))
const step = async (ft: FakeTimers, ms: number) => {
  ft.advance(ms)
  await flush()
}

const okBody = {
  ok: true,
  stale: false,
  remaining: 6000,
  used: 1000,
  total: 7000,
  site: "cn",
  sites: [
    { site: "cn", available: true, accounts: [], activeId: null },
    { site: "intl", available: true, accounts: [], activeId: null },
  ],
  error: null,
}

function clientFor(read: (input?: { site?: "cn" | "intl" }) => Promise<unknown>) {
  return { read }
}

describe("retry state machine", () => {
  it("T1: first RPC failure with no fallback shows error and schedules the first backoff", async () => {
    const ft = new FakeTimers()
    const store = createQuotaStore(
      () => clientFor(async () => { throw new Error("RPC unavailable") }),
      ft,
      ft.now,
    )
    const stop = store.start()
    await flush()
    expect(store.read().status).toBe("error")
    expect(store.read().remaining).toBeNull()
    expect(ft.timeoutDelays[0]).toBe(5000)
    stop()
  })

  it("T2: ok:false is a failure (backoff advances to the second delay)", async () => {
    const ft = new FakeTimers()
    const store = createQuotaStore(
      () => clientFor(async () => ({ ok: false, error: "no key" })),
      ft,
      ft.now,
    )
    const stop = store.start()
    await flush()
    expect(ft.timeoutDelays[0]).toBe(5000)
    await step(ft, 5000)
    expect(ft.timeoutDelays[1]).toBe(10000)
    stop()
  })

  it("T2b: ok:false with an existing reading keeps the numbers and shows stale", async () => {
    const ft = new FakeTimers()
    let good = true
    const store = createQuotaStore(
      () => clientFor(async () => (good ? okBody : { ok: false, error: "no key" })),
      ft,
      ft.now,
    )
    const stop = store.start()
    await flush()
    good = false
    await store.refresh({ force: true })
    await flush()
    expect(store.read().remaining).not.toBeNull()
    expect(store.read().status).toBe("stale")
    stop()
  })

  it("T3: a throwing getClient retries 5 times with exponential delays", async () => {
    const ft = new FakeTimers()
    const store = createQuotaStore(
      () => { throw new Error("no client") },
      ft,
      ft.now,
    )
    const stop = store.start()
    await flush()
    for (const d of [5000, 10000, 20000, 40000]) await step(ft, d)
    expect(ft.timeoutDelays).toEqual([5000, 10000, 20000, 40000, 80000])
    stop()
  })

  it("T4: hover during backoff does not trigger a new read", async () => {
    const ft = new FakeTimers()
    let reads = 0
    const store = createQuotaStore(
      () => clientFor(async () => { reads += 1; throw new Error("fail") }),
      ft,
      ft.now,
    )
    const stop = store.start()
    await flush()
    await store.refresh({ maxAgeMs: 60_000 })
    await flush()
    expect(reads).toBe(1)
    stop()
  })

  it("T4b: force during backoff sends a new request and clears the backoff on success", async () => {
    const ft = new FakeTimers()
    let reads = 0
    const store = createQuotaStore(
      () => clientFor(async () => { reads += 1; return reads === 1 ? Promise.reject(new Error("fail")) : okBody }),
      ft,
      ft.now,
    )
    const stop = store.start()
    await flush()
    const before = ft.clearTimeoutCount
    await store.refresh({ force: true })
    await flush()
    expect(reads).toBe(2)
    expect(ft.clearTimeoutCount).toBeGreaterThan(before)
    ft.advance(300_000)
    expect(ft.timeoutDelays.length).toBe(1)
    stop()
  })

  it("T4c: backoff timer landing on an in-flight request does not double-count", async () => {
    const ft = new FakeTimers()
    let reads = 0
    let resolveSecond: (() => void) | null = null
    const store = createQuotaStore(
      () => clientFor(async () => {
        reads += 1
        if (reads === 1) throw new Error("fail1")
        if (reads === 2) {
          return new Promise((_res, rej) => {
            resolveSecond = () => rej(new Error("fail2"))
          })
        }
        throw new Error("fail3")
      }),
      ft,
      ft.now,
    )
    const stop = store.start()
    await flush()
    await step(ft, 5000) // second request now in flight
    expect(ft.timeoutDelays.length).toBe(1)
    void store.refresh({ force: true }) // reuser while in flight
    resolveSecond!()
    await flush()
    expect(reads).toBe(2) // reuser did not start a new request
    expect(ft.timeoutDelays.length).toBe(2) // only the creator scheduled the next timer
    stop()
  })

  it("T5: 5 failed retries stop, and a later hover recovers (no permanent lockout)", async () => {
    const ft = new FakeTimers()
    let reads = 0
    const store = createQuotaStore(
      () => clientFor(async () => { reads += 1; throw new Error("fail") }),
      ft,
      ft.now,
    )
    const stop = store.start()
    await flush()
    for (const d of [5000, 10000, 20000, 40000, 80000]) await step(ft, d)
    expect(ft.timeoutDelays.length).toBe(5)
    const before = reads
    await store.refresh({ maxAgeMs: 60_000 })
    await flush()
    expect(reads).toBe(before + 1)
    stop()
  })

  it("T6: a success clears the timer and emits once", async () => {
    const ft = new FakeTimers()
    let reads = 0
    const store = createQuotaStore(
      () => clientFor(async () => { reads += 1; return reads === 1 ? Promise.reject(new Error("fail")) : okBody }),
      ft,
      ft.now,
    )
    const statuses: string[] = []
    const off = store.subscribe((q) => statuses.push(q.status))
    const stop = store.start()
    await flush()
    await step(ft, 5000)
    expect(statuses.filter((s) => s === "ok").length).toBe(1)
    expect(ft.clearTimeoutCount).toBeGreaterThan(0)
    off()
    stop()
  })

  it("T7: cleanup cancels the whole retry chain", async () => {
    const ft = new FakeTimers()
    let reads = 0
    const store = createQuotaStore(
      () => clientFor(async () => { reads += 1; throw new Error("fail") }),
      ft,
      ft.now,
    )
    const stop = store.start()
    await flush()
    stop()
    ft.advance(300_000)
    expect(reads).toBe(1)
  })

  it("T8: ok:true && stale:true is a failure that keeps stale numbers and schedules backoff", async () => {
    const ft = new FakeTimers()
    const store = createQuotaStore(
      () => clientFor(async () => ({ ...okBody, stale: true, error: "upstream 500" })),
      ft,
      ft.now,
    )
    const stop = store.start()
    await flush()
    expect(store.read().status).toBe("stale")
    expect(store.read().remaining).toBe(6000)
    expect(ft.timeoutDelays[0]).toBe(5000)
    stop()
  })

  it("T9: a site switch during an in-flight read ends on the last requested site", async () => {
    const ft = new FakeTimers()
    let release = () => {}
    const store = createQuotaStore(
      () => clientFor(async (input) => {
        const s = input?.site ?? "cn"
        if (s === "intl") await new Promise<void>((r) => { release = r })
        return { ...okBody, site: s }
      }),
      ft,
      ft.now,
    )
    const stop = store.start()
    await flush()
    const p2 = store.refresh({ force: true, site: "intl" })
    const p3 = store.refresh({ force: true, site: "cn" })
    release()
    await Promise.all([p2, p3])
    await flush()
    expect(store.read().site).toBe("cn")
    stop()
  })
})

describe("site-aware fallback", () => {
  it("does not restore another site's numbers when the requested site fails", async () => {
    const ft = new FakeTimers()
    let readSite: "cn" | "intl" | undefined
    const store = createQuotaStore(
      () => clientFor(async (input) => {
        readSite = input?.site
        const s = input?.site ?? "cn"
        if (s === "intl") return { ok: false, error: "no key for intl" }
        return { ...okBody, site: "cn" }
      }),
      ft,
      ft.now,
    )
    const stop = store.start()
    await flush()
    expect(store.read().site).toBe("cn")
    expect(store.read().remaining).toBe(6000)

    await store.refresh({ force: true, site: "intl" })
    await flush()
    // intl failed with no numbers: never show cn's balance as if it were intl,
    // and keep tracking intl so a later hover still targets the user's site.
    expect(store.read().remaining).toBeNull()
    expect(store.read().site).toBe("intl")
    expect(readSite).toBe("intl")
    stop()
  })
})

describe("configurable refresh interval", () => {
  it("start() uses the default 10-minute interval", async () => {
    const ft = new FakeTimers()
    const store = createQuotaStore(
      () => clientFor(async () => okBody),
      ft,
      ft.now,
    )
    const stop = store.start()
    expect(ft.intervalDelays[0]).toBe(600000)
    stop()
  })

  it("setRefreshMs rebuilds the interval with the new delay", async () => {
    const ft = new FakeTimers()
    const store = createQuotaStore(
      () => clientFor(async () => okBody),
      ft,
      ft.now,
    )
    const stop = store.start()
    const before = ft.clearIntervalCount
    store.setRefreshMs(60_000)
    expect(ft.clearIntervalCount).toBeGreaterThan(before)
    expect(ft.intervalDelays[ft.intervalDelays.length - 1]).toBe(60000)
    stop()
  })

  it("setRefreshMs before start() only updates the value; start uses it once", async () => {
    const ft = new FakeTimers()
    const store = createQuotaStore(
      () => clientFor(async () => okBody),
      ft,
      ft.now,
    )
    store.setRefreshMs(60_000)
    expect(ft.intervalDelays.length).toBe(0)
    const stop = store.start()
    expect(ft.intervalDelays).toEqual([60000])
    stop()
  })

  it("refresh() without maxAgeMs honors the new refreshMs throttle", async () => {
    const ft = new FakeTimers()
    let reads = 0
    const store = createQuotaStore(
      () => clientFor(async () => { reads += 1; return okBody }),
      ft,
      ft.now,
    )
    const stop = store.start()
    await flush()
    store.setRefreshMs(60_000)
    await step(ft, 59_999)
    await store.refresh()
    expect(reads).toBe(1)
    await step(ft, 1)
    await store.refresh()
    expect(reads).toBe(2)
    stop()
  })
})
