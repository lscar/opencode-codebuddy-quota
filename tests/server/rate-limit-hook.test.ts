import { describe, expect, it } from "bun:test"
import type { SiteAuth } from "../../src/server/login"
import { handleRequest, type ProxyRequest, type ProxyResponse } from "../../src/server/proxy"
import type { RateLimitStore } from "../../src/server/rate-limit-store"
import { createTokenStore } from "../../src/server/token-store"

const auth = (): SiteAuth => ({
  id: "intl:u1",
  accessToken: "jwt-intl",
  refreshToken: "r1",
  expiresAt: Date.now() + 3_600_000,
  refreshExpiresAt: Date.now() + 86_400_000,
  uid: "u1",
  enterpriseId: null,
  realmDomain: "www.codebuddy.ai",
  endpoint: "https://www.codebuddy.ai",
  usageHost: "https://www.codebuddy.ai",
})

const storeWith = () => {
  const a = auth()
  return createTokenStore({
    load: () => ({
      accounts: { cn: [], intl: [a] },
      activeId: { cn: null, intl: a.id },
      selected: "intl",
    }),
    persist: () => {},
  })
}

type ResDouble = ProxyResponse & { chunks: string[]; statusCode: number; headers: Record<string, string> }
const resDouble = (): ResDouble => {
  const chunks: string[] = []
  let statusCode = 200
  const pending: Record<string, string> = {}
  let written: Record<string, string> | null = null
  return {
    status(code: number) { statusCode = code; written = { ...pending } },
    setHeader(k: string, v: string) { if (!written) pending[k.toLowerCase()] = v },
    write(chunk: string | Uint8Array) { chunks.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)) },
    end(chunk?: string | Uint8Array) { if (chunk !== undefined) chunks.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)) },
    get chunks() { return chunks },
    get statusCode() { return statusCode },
    get headers() { return written ?? pending },
  }
}

const req = (): ProxyRequest => ({ url: "/intl/v2/chat/completions", method: "POST" })

function fakeRateStore() {
  const recorded: Array<{ site: string; accountId: string; model: string; input: { message: string; retryAfter: string | null; at: number } }> = []
  const cleared: Array<{ site: string; accountId: string; model: string }> = []
  const store: RateLimitStore = {
    record: (site, accountId, model, input) => { recorded.push({ site, accountId, model, input }) },
    list: () => [],
    clear: (site, accountId, model) => { cleared.push({ site, accountId, model }) },
  }
  return { store, recorded, cleared }
}

describe("proxy rate-limit hook", () => {
  it("records a 429 JSON error with model, message and retry-after", async () => {
    const rl = fakeRateStore()
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ code: 6004, msg: "rate limited", requestId: "r1" }), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "120" },
      })) as unknown as typeof fetch
    const res = resDouble()
    await handleRequest(req(), res, {
      store: storeWith(), fetchImpl,
      readBody: async () => JSON.stringify({ model: "deepseek-v4-pro", messages: [] }),
      rateLimitStore: rl.store,
    })
    expect(rl.recorded.length).toBe(1)
    expect(rl.recorded[0].site).toBe("intl")
    expect(rl.recorded[0].accountId).toBe("intl:u1")
    expect(rl.recorded[0].model).toBe("deepseek-v4-pro")
    expect(rl.recorded[0].input.message).toBe("rate limited")
    expect(rl.recorded[0].input.retryAfter).toBe("120")
    expect(res.statusCode).toBe(429)
    expect(JSON.parse(res.chunks.join("")).error.message).toBe("rate limited")
  })

  it("records a 429 whose body is already OpenAI-shaped (normalized is null)", async () => {
    const rl = fakeRateStore()
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ error: { message: "rate limited", type: "rate_limit_exceeded" } }), {
        status: 429, headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch
    await handleRequest(req(), resDouble(), {
      store: storeWith(), fetchImpl,
      readBody: async () => JSON.stringify({ model: "kimi-k3", messages: [] }),
      rateLimitStore: rl.store,
    })
    expect(rl.recorded.length).toBe(1)
    expect(rl.recorded[0].input.message).toBe("rate limited")
  })

  it("records a non-JSON 429 with a text fallback message", async () => {
    const rl = fakeRateStore()
    const fetchImpl = (async () =>
      new Response("rate limited", { status: 429, headers: { "content-type": "text/plain" } })) as unknown as typeof fetch
    await handleRequest(req(), resDouble(), {
      store: storeWith(), fetchImpl,
      readBody: async () => JSON.stringify({ model: "kimi-k3", messages: [] }),
      rateLimitStore: rl.store,
    })
    expect(rl.recorded.length).toBe(1)
    expect(rl.recorded[0].input.message).toBe("rate limited")
  })

  it("does not record non-429 chat errors", async () => {
    const rl = fakeRateStore()
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ code: 1, msg: "boom" }), {
        status: 500, headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch
    await handleRequest(req(), resDouble(), {
      store: storeWith(), fetchImpl,
      readBody: async () => JSON.stringify({ model: "kimi-k3", messages: [] }),
      rateLimitStore: rl.store,
    })
    expect(rl.recorded.length).toBe(0)
  })

  it("clears the (site,model) on a 2xx chat response", async () => {
    const rl = fakeRateStore()
    const fetchImpl = (async () =>
      new Response('data: {"choices":[]}\n\n', {
        status: 200, headers: { "content-type": "text/event-stream" },
      })) as unknown as typeof fetch
    await handleRequest(req(), resDouble(), {
      store: storeWith(), fetchImpl,
      readBody: async () => JSON.stringify({ model: "kimi-k3", messages: [], stream: true }),
      rateLimitStore: rl.store,
    })
    expect(rl.cleared).toEqual([{ site: "intl", accountId: "intl:u1", model: "kimi-k3" }])
  })

  it("works without a rate-limit store", async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ code: 1, msg: "rate limited" }), {
        status: 429, headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch
    const res = resDouble()
    await handleRequest(req(), res, {
      store: storeWith(), fetchImpl,
      readBody: async () => JSON.stringify({ model: "kimi-k3", messages: [] }),
    })
    expect(res.statusCode).toBe(429)
  })
})
