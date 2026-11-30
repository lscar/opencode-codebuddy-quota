import { describe, expect, it } from "bun:test"
import type { EnsureGatewayDeps, ReleaseGatewayDeps } from "./gateway-owner"
import type { ProxyServer } from "./proxy"
import { setupGateway, type SetupGatewayDeps } from "./gateway-setup"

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
    expect(h.ensureArgs[0].port).toBe(7688)
    // The injected start seam really starts the server handed to ensureGateway.
    await h.ensureArgs[0].start(h.proxy, 7688)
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

  it("(c) a null proxy (EADDRINUSE) still registers and stays releasable", async () => {
    const h = harness({ ensureGateway: async () => null })

    const gw = await setupGateway(h.deps)

    expect(gw.proxy).toBe(null)
    expect(h.stats.register).toBe(1)
    expect(h.stats.release).toBe(0)
    await gw.dispose()
    expect(h.stats.release).toBe(1)
    expect(h.stats.closes).toBe(0)
  })

  it("(d) a non-EADDRINUSE ensure failure is non-fatal: logged, no register, null proxy", async () => {
    const boom = new Error("bind failed: EACCES")
    const logged: string[] = []
    const h = harness({
      ensureGateway: async () => {
        throw boom
      },
      log: (s) => logged.push(s),
    })

    // A failed bind must not abort plugin setup — the baseline only logged it.
    const gw = await setupGateway(h.deps)

    expect(gw.proxy).toBe(null)
    expect(h.stats.register).toBe(0)
    expect(h.stats.release).toBe(0) // T2 already rolled back its own ref
    expect(logged.some((line) => line.includes("EACCES"))).toBe(true)
    // dispose after a failed setup must stay a no-op, not throw
    await gw.dispose()
    expect(h.stats.release).toBe(0)
  })
})
