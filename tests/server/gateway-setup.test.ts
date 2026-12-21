import { describe, expect, it } from "bun:test"
import type { EnsureGatewayDeps, ReleaseGatewayDeps } from "../../src/server/gateway-owner"
import type { ProxyServer } from "../../src/server/proxy"
import { setupGateway, type SetupGatewayDeps } from "../../src/server/gateway-setup"
import { PROXY_PORT } from "../../src/shared"

interface Harness {
  deps: SetupGatewayDeps
  proxy: ProxyServer
  stats: { ensure: number; release: number; register: number; starts: number; closes: number }
  ensureArgs: EnsureGatewayDeps[]
  releaseArgs: ReleaseGatewayDeps[]
}

/** All seams faked — no server is ever bound and no port is ever opened. */
function harness(overrides: Partial<SetupGatewayDeps> = {}): Harness {
  const stats = { ensure: 0, release: 0, register: 0, starts: 0, closes: 0 }
  const ensureArgs: EnsureGatewayDeps[] = []
  const releaseArgs: ReleaseGatewayDeps[] = []
  const proxy: ProxyServer = {
    start: async () => {
      stats.starts++
    },
    close: async () => {
      stats.closes++
    },
  }
  const deps: SetupGatewayDeps = {
    ensureGateway: async (d) => {
      stats.ensure++
      ensureArgs.push(d)
      return proxy
    },
    releaseGateway: (d) => {
      stats.release++
      releaseArgs.push(d)
    },
    createServer: () => proxy,
    register: async () => {
      stats.register++
      return { dispose() {} }
    },
    log: () => {},
    ...overrides,
  }
  return { deps, proxy, stats, ensureArgs, releaseArgs }
}

describe("setupGateway (server wiring)", () => {
  it("(a) ensures once, registers once, returns the ensured proxy; dispose releases but never closes", async () => {
    const h = harness()

    const gw = await setupGateway(h.deps)

    expect(h.stats.ensure).toBe(1)
    expect(h.stats.register).toBe(1)
    expect(gw.proxy).toBe(h.proxy)
    expect(h.stats.release).toBe(0)
    expect(h.ensureArgs[0].port).toBe(PROXY_PORT)
    // The injected start seam really starts the server handed to ensureGateway.
    await h.ensureArgs[0].start(h.proxy, PROXY_PORT)
    expect(h.stats.starts).toBe(1)

    await gw.dispose()
    expect(h.stats.release).toBe(1)
    expect(h.releaseArgs[0].log).toBe(h.deps.log)
    expect(h.stats.closes).toBe(0)
  })

  it("(b) register failure releases once and rethrows the same error", async () => {
    const boom = new Error("register exploded")
    const h = harness({
      register: async () => {
        throw boom
      },
    })

    await expect(setupGateway(h.deps)).rejects.toBe(boom)
    expect(h.stats.ensure).toBe(1)
    expect(h.stats.release).toBe(1)
    expect(h.releaseArgs[0].log).toBe(h.deps.log)
    expect(h.stats.closes).toBe(0)
  })

  it("(c) a null proxy (EADDRINUSE) registers but its dispose releases nothing", async () => {
    // ensureGateway already rolled back this instance's ref on EADDRINUSE, so it
    // never held the server. Releasing here would decrement another instance's
    // live ref and, after grace, close a server this instance does not own.
    const h = harness({ ensureGateway: async () => null })

    const gw = await setupGateway(h.deps)

    expect(gw.proxy).toBe(null)
    expect(h.stats.register).toBe(1)
    expect(h.stats.release).toBe(0)
    await gw.dispose()
    expect(h.stats.release).toBe(0) // no-op: this instance never held a ref
    expect(h.stats.closes).toBe(0)
  })

  it("(d) a non-EADDRINUSE bind failure is non-fatal AND still registers RPC", async () => {
    const boom = new Error("bind failed: EACCES")
    const logged: string[] = []
    const h = harness({
      ensureGateway: async () => {
        throw boom
      },
      log: (s) => logged.push(s),
    })

    // The baseline logged a failed bind then registered unconditionally: the
    // login/config panel stayed usable even when only forwarding was down.
    const gw = await setupGateway(h.deps)

    expect(gw.proxy).toBe(null)
    expect(h.stats.register).toBe(1) // panel stays available
    expect(h.stats.release).toBe(0) // ensureGateway rolled back its own ref
    expect(logged.some((line) => line.includes("EACCES"))).toBe(true)
    await gw.dispose()
    expect(h.stats.release).toBe(0) // dispose is a no-op
  })

  it("(e) dispose is idempotent — repeated calls release at most once", async () => {
    const h = harness() // normal path: real proxy, holds a ref
    const gw = await setupGateway(h.deps)
    expect(h.stats.release).toBe(0)

    await gw.dispose()
    await gw.dispose()
    await gw.dispose()
    expect(h.stats.release).toBe(1) // exactly once, not three times
  })
})
