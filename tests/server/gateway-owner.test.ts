import { afterEach, describe, expect, it } from "bun:test"
import type { EnsureGatewayDeps, GatewayOwnerState } from "../../src/server/gateway-owner"
import {
  ensureGateway,
  getGatewayRefCount,
  OWNER_KEY,
  releaseGateway,
  resetGatewayOwnerForTests,
} from "../../src/server/gateway-owner"
import { healthBody, processNonce, type ProxyServer } from "../../src/server/proxy"
import { PROXY_PORT } from "../../src/shared"

const PORT = PROXY_PORT
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const noLog = () => {}

interface FakeServer extends ProxyServer {
  starts: number
  closes: number
}

function fakeServer(): FakeServer {
  const server: FakeServer = {
    starts: 0,
    closes: 0,
    start: async () => {
      server.starts++
    },
    close: async () => {
      server.closes++
    },
  }
  return server
}

/** Read the process-wide state directly so the tests can assert timer/generation internals. */
function state(): GatewayOwnerState | undefined {
  return (globalThis as unknown as Record<PropertyKey, GatewayOwnerState | undefined>)[OWNER_KEY]
}

/** Assert the owner actually exists before reading its nullable fields. */
function liveState(): GatewayOwnerState {
  const s = state()
  expect(s).toBeDefined()
  return s as GatewayOwnerState
}

interface MakeOptions {
  log?: (s: string) => void
  start?: (s: ProxyServer, port: number) => Promise<void>
  probe?: () => Promise<boolean>
  probeMs?: number
  fetchImpl?: typeof fetch
}

function makeDeps(
  createServer: () => ProxyServer,
  options: MakeOptions = {},
): {
  deps: EnsureGatewayDeps
  stats: { created: number; starts: number }
} {
  const stats = { created: 0, starts: 0 }
  const deps: EnsureGatewayDeps = {
    port: PORT,
    createServer: () => {
      stats.created++
      return createServer()
    },
    start:
      options.start ??
      (async (s: ProxyServer, port: number) => {
        stats.starts++
        await s.start(port)
      }),
    log: options.log ?? noLog,
    ...(options.probe === undefined ? {} : { probe: options.probe }),
    ...(options.probeMs === undefined ? {} : { probeMs: options.probeMs }),
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  }
  return { deps, stats }
}

afterEach(() => resetGatewayOwnerForTests())

describe("gateway owner", () => {
  it("(a) cold ensure starts once; a second ensure reuses the same server without rebinding", async () => {
    const server = fakeServer()
    const { deps, stats } = makeDeps(() => server)

    const first = await ensureGateway(deps)
    expect(first).toBe(server)
    expect(stats.created).toBe(1)
    expect(stats.starts).toBe(1)
    expect(server.starts).toBe(1)

    const second = await ensureGateway(deps)
    expect(second).toBe(server)
    expect(stats.created).toBe(1)
    expect(stats.starts).toBe(1)
    expect(server.starts).toBe(1)
    expect(getGatewayRefCount()).toBe(2)
  })

  it("(b) a live ref and the grace window both delay close until the last release", async () => {
    const server = fakeServer()
    const { deps } = makeDeps(() => server)
    await ensureGateway(deps)
    await ensureGateway(deps)

    releaseGateway({ log: noLog, graceMs: 100 })
    expect(getGatewayRefCount()).toBe(1)
    expect(server.closes).toBe(0)
    await sleep(30) // well under the grace window
    expect(server.closes).toBe(0)

    releaseGateway({ log: noLog, graceMs: 100 })
    expect(getGatewayRefCount()).toBe(0)
    expect(liveState().server).toBe(server)
    await sleep(30) // still under grace — a narrow 5ms window was flaky on loaded CI
    expect(server.closes).toBe(0)
    await sleep(150) // comfortably past grace
    expect(server.closes).toBe(1)
    expect(liveState().server).toBe(null)
  })

  it("(c) an ensure inside grace cancels the timer and keeps the same server", async () => {
    const server = fakeServer()
    const { deps } = makeDeps(() => server)
    await ensureGateway(deps)
    releaseGateway({ log: noLog, graceMs: 100 })
    expect(liveState().closeTimer).not.toBe(null)

    const reused = await ensureGateway(deps)
    expect(reused).toBe(server)
    expect(liveState().closeTimer).toBe(null)
    await sleep(150) // comfortably past the original grace deadline
    expect(server.closes).toBe(0)
    expect(liveState().server).toBe(server)
    expect(getGatewayRefCount()).toBe(1)
  })

  it("(d) a stale timer after a generation change must not close the newer server", async () => {
    const first = fakeServer()
    const second = fakeServer()
    const queue = [first, second]
    const { deps } = makeDeps(() => queue.shift() ?? second)

    await ensureGateway(deps)
    releaseGateway({ log: noLog, graceMs: 200 }) // gen 1, stale timer would fire at +200ms
    expect(liveState().generation).toBe(1)

    await ensureGateway(deps) // cancels that timer, reuses `first`
    releaseGateway({ log: noLog, graceMs: 30 }) // gen 2, fresh timer at +30ms
    expect(liveState().generation).toBe(2)

    await sleep(70) // past gen 2's deadline, well before gen 1's stale deadline
    expect(first.closes).toBe(1)
    expect(second.closes).toBe(0)

    await ensureGateway(deps) // binds `second` after `first` was closed
    expect(liveState().server).toBe(second)
    await sleep(180) // well past the original gen-1 stale deadline
    expect(second.closes).toBe(0) // stale timer must not close the newer server
    expect(first.closes).toBe(1)
  })

  it("(e) a start rejection rethrows and rolls back the ref count", async () => {
    const server = fakeServer()
    const boom = new Error("bind failed")
    const { deps, stats } = makeDeps(() => server, {
      start: async () => {
        throw boom
      },
    })

    await expect(ensureGateway(deps)).rejects.toBe(boom)
    expect(getGatewayRefCount()).toBe(0)
    expect(liveState().server).toBe(null)
    expect(stats.created).toBe(1)

    // The rolled-back owner can bind again on a later attempt.
    const recovered = await ensureGateway({
      ...deps,
      start: async (s: ProxyServer, port: number) => {
        await s.start(port)
      },
    })
    expect(recovered).toBe(server)
    expect(getGatewayRefCount()).toBe(1)
  })

  it("(f) a stale timer callback from an older generation is ignored even if it still fires", async () => {
    const server = fakeServer()
    const { deps } = makeDeps(() => server)
    await ensureGateway(deps)

    // Capture the scheduled callbacks instead of letting time pass: this forces
    // the generation guard itself (clearTimeout alone would hide it).
    const realSetTimeout = globalThis.setTimeout
    const callbacks: Array<() => void> = []
    globalThis.setTimeout = ((fn: () => void) => {
      callbacks.push(fn)
      return 0 as unknown as ReturnType<typeof setTimeout>
    }) as typeof setTimeout
    try {
      releaseGateway({ log: noLog, graceMs: 1_000 }) // generation 1 -> callbacks[0]
      await ensureGateway(deps) // cancels it, reuses the server
      releaseGateway({ log: noLog, graceMs: 1_000 }) // generation 2 -> callbacks[1]
    } finally {
      globalThis.setTimeout = realSetTimeout
    }

    expect(liveState().generation).toBe(2)
    expect(server.closes).toBe(0)
    callbacks[0]!() // stale timer runs late
    expect(server.closes).toBe(0) // generation mismatch: must not close
    callbacks[1]!() // current timer runs
    expect(server.closes).toBe(1)
    expect(liveState().server).toBe(null)
  })

  it("(g) concurrent cold ensures share one in-flight start (single bind, both hold refs)", async () => {
    const server = fakeServer()
    // Hold the first start open until both callers have entered the cold path.
    let beginFirst: () => void = () => {}
    const firstStarted = new Promise<void>((resolve) => {
      beginFirst = resolve
    })
    let startCalls = 0
    const { deps, stats } = makeDeps(() => server, {
      start: async (s: ProxyServer, port: number) => {
        startCalls++
        if (startCalls === 1) {
          await firstStarted // keep state.server null while caller 2 arrives
          await s.start(port)
          return
        }
        // A second concurrent cold bind would collide on a real socket.
        throw eaddrinuseError()
      },
    })

    const first = ensureGateway(deps)
    // Let caller 1 reach the await inside start before caller 2 enters.
    await Promise.resolve()
    await Promise.resolve()
    const second = ensureGateway(deps)
    beginFirst()

    const [a, b] = await Promise.all([first, second])
    // Both callers must observe the single bound server, not a null proxy.
    expect(a).toBe(server)
    expect(b).toBe(server)
    expect(stats.created).toBe(1)
    expect(startCalls).toBe(1) // only one concurrent bind reached start
    expect(server.starts).toBe(1)
    expect(getGatewayRefCount()).toBe(2)
  })

  it("(h) a redundant release after refs hit zero cannot invalidate a pending close timer", async () => {
    const server = fakeServer()
    const { deps } = makeDeps(() => server)
    await ensureGateway(deps)

    releaseGateway({ log: noLog, graceMs: 15 }) // refs 0, timer scheduled, generation N
    // A stray/duplicate release arrives while the close timer is pending.
    releaseGateway({ log: noLog, graceMs: 15 }) // redundant: refs already 0

    await sleep(50)
    expect(getGatewayRefCount()).toBe(0)
    expect(server.closes).toBe(1)
    expect(liveState().server).toBe(null)
  })

  it("(i) a close failure is logged, not thrown, and the owner state is cleared", async () => {
    const server = fakeServer()
    server.close = async () => { throw new Error("close exploded") }
    const logs: string[] = []
    const { deps } = makeDeps(() => server, { log: (s) => logs.push(s) })
    await ensureGateway(deps)

    // No synchronous throw from release even though close will reject.
    expect(() => releaseGateway({ log: (s) => logs.push(s), graceMs: 10 })).not.toThrow()
    await sleep(40)
    expect(logs.some((l) => l.includes("close exploded"))).toBe(true)
    expect(liveState().server).toBe(null) // ownership dropped despite close failure

    // A throwing logger must not turn the close rejection into an unhandled
    // rejection either.
    resetGatewayOwnerForTests()
    const s2 = fakeServer()
    s2.close = async () => { throw new Error("close exploded 2") }
    const { deps: d2 } = makeDeps(() => s2)
    await ensureGateway(d2)
    expect(() => releaseGateway({ log: () => { throw new Error("logger down") }, graceMs: 10 })).not.toThrow()
    await sleep(40)
    expect(liveState().server).toBe(null)
  })
})

/** A realistic Node-style EADDRINUSE failure (code + message). */
function eaddrinuseError(): NodeJS.ErrnoException {
  const error = new Error(
    "listen EADDRINUSE: address already in use 127.0.0.1:7688",
  ) as NodeJS.ErrnoException
  error.code = "EADDRINUSE"
  return error
}

interface FetchCall {
  url: string
  signal: AbortSignal | undefined
}

/** Build a `typeof fetch` seam that records calls without touching the network. */
function fakeFetch(
  outcome: { status: number; body: string } | Error,
): { fetchImpl: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = []
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, signal: init?.signal as AbortSignal | undefined })
    if (outcome instanceof Error) throw outcome
    return {
      status: outcome.status,
      ok: outcome.status >= 200 && outcome.status < 300,
      json: async () => JSON.parse(outcome.body),
    } as unknown as Response
  }) as unknown as typeof fetch
  return { fetchImpl, calls }
}

describe("gateway owner — EADDRINUSE probe", () => {
  it("(a) EADDRINUSE returns null without claiming ownership; probe stops on true", async () => {
    const server = fakeServer()
    let ticks = 0
    const { deps } = makeDeps(() => server, {
      start: async () => {
        throw eaddrinuseError()
      },
      probe: async () => {
        ticks++
        return ticks >= 2 // false, then true
      },
      probeMs: 5,
    })

    try {
      expect(await ensureGateway(deps)).toBe(null)
      expect(getGatewayRefCount()).toBe(0)
      expect(liveState().server).toBe(null)
      expect(liveState().probeTimer).not.toBe(null)

      await sleep(120)
      expect(ticks).toBeGreaterThanOrEqual(2)
      expect(liveState().probeTimer).toBe(null) // stopped once probe returned true
      const settled = ticks
      await sleep(60)
      expect(ticks).toBe(settled) // no further ticks
    } finally {
      resetGatewayOwnerForTests()
    }
  })

  it("(b) a non-EADDRINUSE start error rethrows, rolls back refs, and starts no probe", async () => {
    const server = fakeServer()
    const boom = new Error("boom")
    let probeCalls = 0
    const { deps, stats } = makeDeps(() => server, {
      start: async () => {
        throw boom
      },
      probe: async () => {
        probeCalls++
        return true
      },
      probeMs: 5,
    })

    await expect(ensureGateway(deps)).rejects.toBe(boom)
    expect(getGatewayRefCount()).toBe(0)
    expect(liveState().server).toBe(null)
    expect(liveState().probeTimer).toBe(null)
    expect(probeCalls).toBe(0)
    expect(stats.created).toBe(1)
    await sleep(30)
    expect(probeCalls).toBe(0)
  })

  it("(c) the default probe calls bare /health and gates on status/service + process nonce", async () => {
    const foreignBody = JSON.stringify({
      status: "ok",
      service: "codebuddy-quota",
      nonce: processNonce() + "-foreign",
    })
    const cases: Array<{
      name: string
      outcome: { status: number; body: string } | Error
      healthy: boolean
      foreignLog?: boolean
    }> = [
      { name: "own gateway", outcome: { status: 200, body: healthBody() }, healthy: true },
      {
        name: "wrong body",
        outcome: { status: 200, body: '{"status":"ok","service":"other"}' },
        healthy: false,
      },
      { name: "non-200", outcome: { status: 503, body: healthBody() }, healthy: false },
      { name: "throw", outcome: new Error("network down"), healthy: false },
      { name: "foreign nonce", outcome: { status: 200, body: foreignBody }, healthy: false, foreignLog: true },
    ]

    for (const testCase of cases) {
      resetGatewayOwnerForTests()
      const { fetchImpl, calls } = fakeFetch(testCase.outcome)
      const logs: string[] = []
      const { deps } = makeDeps(() => fakeServer(), {
        start: async () => {
          throw eaddrinuseError()
        },
        fetchImpl,
        log: (s) => logs.push(s),
        probeMs: 5,
      })

      try {
        expect(await ensureGateway(deps)).toBe(null)
        await sleep(80)
        expect(calls.length).toBeGreaterThan(0)
        expect(calls[0]!.url).toBe(`http://127.0.0.1:${PORT}/health`)
        expect(calls[0]!.url).not.toContain("?") // bare path only
        expect(calls[0]!.signal).toBeInstanceOf(AbortSignal)
        if (testCase.healthy) {
          expect(calls.length).toBe(1) // loop stopped
          expect(liveState().probeTimer).toBe(null)
        } else {
          expect(calls.length).toBeGreaterThan(1) // loop keeps probing
          expect(liveState().probeTimer).not.toBe(null)
        }
        if (testCase.foreignLog) {
          expect(logs.some((l) => l.includes("another OpenCode instance"))).toBe(true)
          expect(logs.some((l) => l.includes("close the duplicate"))).toBe(true)
        }
      } finally {
        resetGatewayOwnerForTests()
      }
    }
  })

  it("(d) resetGatewayOwnerForTests clears the probe interval", async () => {
    let probeCalls = 0
    const { deps } = makeDeps(() => fakeServer(), {
      start: async () => {
        throw eaddrinuseError()
      },
      probe: async () => {
        probeCalls++
        return false // never stops on its own — only reset can clear it
      },
      probeMs: 5,
    })

    expect(await ensureGateway(deps)).toBe(null)
    await sleep(40)
    expect(probeCalls).toBeGreaterThan(0)
    const beforeReset = probeCalls

    resetGatewayOwnerForTests()
    expect(state()).toBeUndefined()
    await sleep(60)
    expect(probeCalls).toBe(beforeReset) // no ticks survived the reset
  })

  it("(e) EADDRINUSE is recognized by message text or by code alone", async () => {
    const errors: unknown[] = [
      new Error("listen EADDRINUSE 127.0.0.1:7688"),
      new Error("listen address already in use 127.0.0.1:7688"),
      Object.assign(new Error("bind failed"), { code: "EADDRINUSE" }),
    ]
    for (const error of errors) {
      resetGatewayOwnerForTests()
      const { deps } = makeDeps(() => fakeServer(), {
        start: async () => {
          throw error
        },
        probe: async () => true,
        probeMs: 100,
      })
      try {
        expect(await ensureGateway(deps)).toBe(null)
        expect(getGatewayRefCount()).toBe(0)
        expect(liveState().probeTimer).not.toBe(null)
      } finally {
        resetGatewayOwnerForTests()
      }
    }
  })

  it("(f) a throwing probe is logged and tolerated, and a throwing logger cannot break the loop", async () => {
    const logs: string[] = []
    const log = (message: string) => {
      logs.push(message)
      throw new Error("logger down")
    }
    let ticks = 0
    const { deps } = makeDeps(() => fakeServer(), {
      start: async () => {
        throw eaddrinuseError()
      },
      log,
      probe: async () => {
        ticks++
        if (ticks === 1) throw new Error("probe down")
        return true
      },
      probeMs: 5,
    })

    try {
      expect(await ensureGateway(deps)).toBe(null) // the throwing logger must not break ensure
      await sleep(80)
      expect(ticks).toBeGreaterThanOrEqual(2)
      expect(liveState().probeTimer).toBe(null)
      expect(logs.some((message) => message.includes("probe down"))).toBe(true)
    } finally {
      resetGatewayOwnerForTests()
    }
  })

  it("(g) a redundant release after EADDRINUSE cannot underflow refs or block a later close", async () => {
    const failed = fakeServer()
    const bound = fakeServer()
    const { deps: failedDeps } = makeDeps(() => failed, {
      start: async () => {
        throw eaddrinuseError()
      },
      probe: async () => true,
      probeMs: 1_000, // cleared by reset; no tick needed in this test
    })

    resetGatewayOwnerForTests()
    expect(await ensureGateway(failedDeps)).toBe(null)
    expect(getGatewayRefCount()).toBe(0)

    // Task 4 disposes a null proxy too: that release must not drive refs below zero
    // nor schedule a close for a holder that never existed.
    releaseGateway({ log: noLog, graceMs: 10 })
    expect(getGatewayRefCount()).toBe(0)
    expect(liveState().closeTimer).toBe(null)

    const { deps: boundDeps } = makeDeps(() => bound)
    expect(await ensureGateway(boundDeps)).toBe(bound)
    expect(getGatewayRefCount()).toBe(1)

    releaseGateway({ log: noLog, graceMs: 10 })
    expect(getGatewayRefCount()).toBe(0)
    await sleep(45)
    expect(bound.closes).toBe(1)
    expect(liveState().server).toBe(null)
  })

  it("(h) the probe loop is stopped when the last holder releases with no owned server", async () => {
    let probeCalls = 0
    const { deps } = makeDeps(() => fakeServer(), {
      start: async () => {
        throw eaddrinuseError()
      },
      probe: async () => {
        probeCalls++
        return false // port stays foreign; loop would run forever
      },
      probeMs: 5,
    })

    expect(await ensureGateway(deps)).toBe(null) // refs rolled back to 0, probe running
    await sleep(30)
    expect(probeCalls).toBeGreaterThan(0)
    expect(liveState().probeTimer).not.toBe(null)

    // A null-proxy setup still disposes. With no owner and refs 0, the probe
    // loop must be torn down instead of leaking past the plugin's lifetime.
    releaseGateway({ log: noLog, graceMs: 10 })
    expect(liveState().probeTimer).toBe(null)
    const settled = probeCalls
    await sleep(40)
    expect(probeCalls).toBe(settled) // no ticks after release
  })

  it("(i) probe-stop log is neutral: responder present, no rebind claimed", async () => {
    const logs: string[] = []
    const { deps } = makeDeps(() => fakeServer(), {
      start: async () => {
        throw eaddrinuseError()
      },
      log: (s) => logs.push(s),
      probe: async () => true, // a /health responder appears
      probeMs: 5,
    })

    try {
      expect(await ensureGateway(deps)).toBe(null)
      await sleep(40)
      expect(liveState().server).toBe(null) // still no ownership
      // The probe observes a responder; it never (re)binds. The log must be
      // neutral — no false "foreign"/"recovered"/"no ownership taken" claim,
      // and it must state that this process did not rebind.
      expect(logs.some((line) => /recovered the port|foreign|no ownership|not taken/i.test(line))).toBe(false)
      expect(logs.some((line) => /responder present.*no rebind/i.test(line))).toBe(true)
    } finally {
      resetGatewayOwnerForTests()
    }
  })

  it("(k) a successful re-bind after EADDRINUSE clears the stale probe timer", async () => {
    const server = fakeServer()
    let shouldFail = true
    const logs: string[] = []
    const { deps } = makeDeps(() => server, {
      start: async (s, port) => {
        if (shouldFail) throw eaddrinuseError()
        await s.start(port)
      },
      log: (s) => logs.push(s),
      probe: async () => false,
      probeMs: 100_000, // prevent auto ticks so the test is deterministic
    })

    try {
      expect(await ensureGateway(deps)).toBe(null)
      expect(liveState().probeTimer).not.toBe(null) // probe started on EADDRINUSE

      // Port frees up; a later ensure binds successfully in this process.
      shouldFail = false
      expect(await ensureGateway(deps)).toBe(server)
      expect(liveState().server).toBe(server)
      expect(liveState().probeTimer).toBe(null) // stale probe must be torn down
      await sleep(20)
      expect(logs.some((l) => /foreign|no ownership|not taken/i.test(l))).toBe(false)
    } finally {
      resetGatewayOwnerForTests()
    }
  })

  it("(l) a cold bind waits for an in-flight close instead of racing it into EADDRINUSE", async () => {
    let resolveClose: () => void = () => {}
    let closeStarted = false
    const server = fakeServer()
    // close stays pending until we resolve it: the port is not released yet
    // (e.g. keep-alive sockets still draining).
    server.close = async () => {
      closeStarted = true
      await new Promise<void>((resolve) => { resolveClose = resolve })
    }
    let portFree = false
    const { deps } = makeDeps(() => server, {
      start: async (s, port) => {
        if (!portFree) throw eaddrinuseError()
        await s.start(port)
      },
      probe: async () => false,
      probeMs: 100_000,
    })

    try {
      portFree = true
      expect(await ensureGateway(deps)).toBe(server) // initial bind

      portFree = false
      releaseGateway({ log: noLog, graceMs: 5 })
      await sleep(25) // grace elapses, close starts but stays pending
      expect(closeStarted).toBe(true)
      expect(liveState().server).toBe(null)
      expect(liveState().closing).not.toBe(null)

      // A new ensure arrives while the port is still closing. It must wait for
      // the close to finish, then bind — not race ahead to EADDRINUSE/null.
      const pending = ensureGateway(deps)
      portFree = true
      resolveClose()
      expect(await pending).toBe(server) // reacquired, never a null proxy
      expect(liveState().closing).toBe(null)
    } finally {
      resetGatewayOwnerForTests()
    }
  })
})
