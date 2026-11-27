import { afterEach, describe, expect, it } from "bun:test"
import type { GatewayOwnerState } from "./gateway-owner"
import {
  ensureGateway,
  getGatewayRefCount,
  releaseGateway,
  resetGatewayOwnerForTests,
} from "./gateway-owner"
import type { ProxyServer } from "./proxy"

const PORT = 7688
const KEY = Symbol.for("codebuddy-quota.gateway.owner")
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
  return (globalThis as unknown as Record<PropertyKey, GatewayOwnerState | undefined>)[KEY]
}

interface MakeOptions {
  graceMs?: number
  log?: (s: string) => void
  start?: (s: ProxyServer, port: number) => Promise<void>
}

function makeDeps(
  createServer: () => ProxyServer,
  options: MakeOptions = {},
): {
  deps: {
    port: number
    createServer: () => ProxyServer
    start: (s: ProxyServer, port: number) => Promise<void>
    log: (s: string) => void
    graceMs?: number
  }
  stats: { created: number; starts: number }
} {
  const stats = { created: 0, starts: 0 }
  const deps = {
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
    ...(options.graceMs === undefined ? {} : { graceMs: options.graceMs }),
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
    const { deps } = makeDeps(() => server, { graceMs: 20 })
    await ensureGateway(deps)
    await ensureGateway(deps)

    releaseGateway({ log: noLog, graceMs: 20 })
    expect(getGatewayRefCount()).toBe(1)
    expect(server.closes).toBe(0)
    await sleep(40)
    expect(server.closes).toBe(0)

    releaseGateway({ log: noLog, graceMs: 20 })
    expect(getGatewayRefCount()).toBe(0)
    expect(state()?.server).toBe(server)
    await sleep(5)
    expect(server.closes).toBe(0)
    await sleep(45)
    expect(server.closes).toBe(1)
    expect(state()?.server).toBe(null)
  })

  it("(c) an ensure inside grace cancels the timer and keeps the same server", async () => {
    const server = fakeServer()
    const { deps } = makeDeps(() => server, { graceMs: 60 })
    await ensureGateway(deps)
    releaseGateway({ log: noLog, graceMs: 60 })
    expect(state()?.closeTimer).not.toBe(null)

    const reused = await ensureGateway(deps)
    expect(reused).toBe(server)
    expect(state()?.closeTimer).toBe(null)
    await sleep(100)
    expect(server.closes).toBe(0)
    expect(state()?.server).toBe(server)
    expect(getGatewayRefCount()).toBe(1)
  })

  it("(d) a stale timer after a generation change must not close the newer server", async () => {
    const first = fakeServer()
    const second = fakeServer()
    const queue = [first, second]
    const { deps } = makeDeps(() => queue.shift() ?? second, { graceMs: 100 })

    await ensureGateway(deps)
    releaseGateway({ log: noLog, graceMs: 100 }) // gen 1, timer for `first` originally at +100ms
    expect(state()?.generation).toBe(1)

    await ensureGateway(deps) // cancels that timer, reuses `first`
    releaseGateway({ log: noLog, graceMs: 15 }) // gen 2, fresh timer at +15ms
    expect(state()?.generation).toBe(2)

    await sleep(45)
    expect(first.closes).toBe(1)
    expect(second.closes).toBe(0)

    await ensureGateway(deps) // binds `second` after `first` was closed
    expect(state()?.server).toBe(second)
    await sleep(90) // well past the original +100ms deadline
    expect(second.closes).toBe(0)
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
    expect(state()?.server).toBe(null)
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
    const { deps } = makeDeps(() => server, { graceMs: 1_000 })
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

    expect(state()?.generation).toBe(2)
    expect(server.closes).toBe(0)
    callbacks[0]!() // stale timer runs late
    expect(server.closes).toBe(0) // generation mismatch: must not close
    callbacks[1]!() // current timer runs
    expect(server.closes).toBe(1)
    expect(state()?.server).toBe(null)
  })
})
