import { describe, expect, it } from "bun:test"
import { createServer, request } from "node:http"
import type { AddressInfo } from "node:net"
import type { SiteAuth } from "../../src/server/login"
import { createProxy } from "../../src/server/proxy"
import { createTokenStore } from "../../src/server/token-store"

/**
 * The real socket path, not the injected doubles: the gateway's availability
 * problem showed up as ECONNREFUSED from OpenCode, which only a real listener
 * can reproduce. Everything here talks to an actual bound port.
 */

const auth = (): SiteAuth => ({
  id: "cn:u1",
  accessToken: "jwt-cn",
  refreshToken: "r1",
  expiresAt: Date.now() + 3_600_000,
  refreshExpiresAt: Date.now() + 86_400_000,
  uid: "u1",
  enterpriseId: null,
  realmDomain: "www.codebuddy.cn",
  endpoint: "https://copilot.tencent.com",
  usageHost: "https://www.codebuddy.cn",
})

const store = () =>
  createTokenStore({
    load: () => ({
      accounts: { cn: [auth()], intl: [] },
      activeId: { cn: "cn:u1", intl: null },
      selected: "cn",
    }),
    persist: () => {},
  })

/** Start a proxy on an ephemeral port and return its port and a closer. */
async function proxyOn(port = 0) {
  const server = createProxy({ store: store() })
  if (port === 0) {
    // `start` binds the fixed port internally, so pick a free one first.
    const probe = createServer()
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", () => resolve()))
    port = (probe.address() as AddressInfo).port
    await new Promise<void>((resolve) => probe.close(() => resolve()))
  }
  await server.start(port)
  return { port, close: () => server.close() }
}

/** One real request; resolves with the status, or the socket error code. */
const call = (port: number, path: string, method = "GET", body?: string) => {
  return new Promise<{ status?: number; error?: string }>((resolve) => {
    const req = request(
      {
        port,
        host: "127.0.0.1",
        path,
        method,
        agent: false,
        headers: body
          ? { "content-type": "application/json", "content-length": Buffer.byteLength(body) }
          : {},
      },
      (res) => {
        res.resume()
        res.on("end", () => resolve({ status: res.statusCode }))
      },
    )
    req.on("error", (e: NodeJS.ErrnoException) => resolve({ error: e.code ?? e.message }))
    if (body) req.write(body)
    req.end()
  })
}

const freePort = async () => {
  const probe = createServer()
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", () => resolve()))
  const port = (probe.address() as AddressInfo).port
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  return port
}

describe("createProxy over a real socket", () => {
  it("serves a request, then refuses connections after close", async () => {
    const { port, close } = await proxyOn()
    expect((await call(port, "/cn/v2/models")).status).not.toBeUndefined()
    await close()
    const afterClose = await call(port, "/cn/v2/models")
    expect(afterClose.error).toBe("ECONNREFUSED")
  })
  it("keeps serving local routes after the owning run is stopped and rebound", async () => {
    // Free the port first so the run below is guaranteed to own it.
    const port = await freePort()
    const first = await proxyOn(port)
    expect((await call(port, "/cn/v2/models")).error).toBeUndefined()
    await first.close()

    // The gap the user saw as "intermittent": a stopped run leaves nothing bound.
    expect((await call(port, "/cn/v2/models")).error).toBe("ECONNREFUSED")

    // A later run rebinds the same port and service resumes.
    const next = await proxyOn(port)
    expect((await call(port, "/cn/v2/models")).error).toBeUndefined()
    await next.close()
  })

  it("keeps serving local routes while clients abort their connections", async () => {
    const { port, close } = await proxyOn()
    try {
      // Only the local route is exercised: the upstream path would make a real
      // network call, and this test is about the listener, not the quota.
      await Promise.all(
        Array.from({ length: 25 }, () =>
          new Promise<void>((resolve) => {
            const req = request(
              { port, host: "127.0.0.1", path: "/cn/v2/models", method: "GET", agent: false },
              (res) => {
                res.once("data", () => {
                  req.destroy()
                  resolve()
                })
                res.on("end", resolve)
              },
            )
            req.on("error", () => resolve())
            req.end()
          }),
        ),
      )
      // The listener must still be there after 25 aborted connections.
      const after = await call(port, "/cn/v2/models")
      expect(after.status).not.toBeUndefined()
      expect(after.error).toBeUndefined()
    } finally {
      await close()
    }
  })
})




