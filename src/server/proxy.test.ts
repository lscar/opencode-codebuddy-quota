import { describe, expect, it } from "bun:test"
import { Server } from "node:http"
import { createLocalEmbedder, resetLocalEmbedderForTests } from "./embedding-local"
import type { SiteAuth } from "./login"
import { createTokenStore } from "./token-store"
import { createProxy, DEFAULT_LISTEN_OPTIONS, handleRequest, HEALTH_BODY, healthBody, processNonce, routeSite, upstreamUrl, type ProxyRequest, type ProxyResponse } from "./proxy"

const auth = (): SiteAuth => ({
  id: "cn:u1",
  accessToken: "jwt-cn",
  refreshToken: "r1",
  expiresAt: Date.now() + 3_600_000,
  refreshExpiresAt: Date.now() + 86_400_000,
  uid: "u1",
  enterpriseId: "ent-1",
  realmDomain: "www.codebuddy.cn",
  endpoint: "https://copilot.tencent.com",
  usageHost: "https://www.codebuddy.cn",
})

describe("routeSite", () => {
  it("maps cn/intl prefixes and rejects others", () => {
    expect(routeSite("/cn/v2/chat/completions")).toBe("cn")
    expect(routeSite("/intl/v2/chat/completions")).toBe("intl")
    expect(routeSite("/other")).toBe(null)
  })
})

describe("upstreamUrl", () => {
  it("appends the path after /v2 to the endpoint", () => {
    expect(upstreamUrl("cn", "chat/completions")).toBe("https://copilot.tencent.com/v2/chat/completions")
    expect(upstreamUrl("intl", "chat/completions")).toBe("https://www.codebuddy.ai/v2/chat/completions")
  })
})

/**
 * Response double that models Node's writeHead: headers set before `status()`
 * are captured exactly once; later setHeader calls are ignored (as Node throws).
 */
function resDouble(): ProxyResponse & { chunks: string[]; statusCode: number; headers: Record<string, string> } {
  const chunks: string[] = []
  let statusCode = 200
  const pending: Record<string, string> = {}
  let written: Record<string, string> | null = null
  return {
    status(code: number) {
      statusCode = code
      written = { ...pending } // writeHead captures headers at this instant
    },
    setHeader(k: string, v: string) {
      if (!written) pending[k.toLowerCase()] = v // after writeHead Node would throw
    },
    write(chunk: string | Uint8Array) { chunks.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)) },
    end(chunk?: string | Uint8Array) { if (chunk !== undefined) chunks.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)) },
    get chunks() { return chunks },
    get statusCode() { return statusCode },
    get headers() { return written ?? pending },
  }
}

describe("handleRequest", () => {
  const storeWith = (site: "cn" | "intl" = "cn") => {
    const cn = auth()
    const intlAuth: SiteAuth = {
      ...cn, id: "intl:u1", enterpriseId: null, realmDomain: "www.codebuddy.ai",
      endpoint: "https://www.codebuddy.ai", usageHost: "https://www.codebuddy.ai",
    }
    const store = createTokenStore({
      load: () => ({
        accounts: { cn: site === "cn" ? [cn] : [], intl: site === "intl" ? [intlAuth] : [] },
        activeId: { cn: site === "cn" ? cn.id : null, intl: site === "intl" ? intlAuth.id : null },
        selected: site,
      }),
      persist: () => {},
    })
    return store
  }

  it("serves GET /health with the contract fields + process nonce, no store/fetch/body access", async () => {
    const untouched = {
      get: () => { throw new Error("store.get must not be called for /health") },
      ensureFresh: () => { throw new Error("store.ensureFresh must not be called for /health") },
    } as unknown as ReturnType<typeof storeWith>
    const fetchImpl = (() => { throw new Error("fetchImpl must not be called for /health") }) as unknown as typeof fetch
    const readBody = () => { throw new Error("readBody must not be called for /health") }
    const res = resDouble()
    await handleRequest({ url: "/health", method: "GET" }, res, { store: untouched, fetchImpl, readBody })

    expect(res.statusCode).toBe(200)
    expect(res.headers["content-type"]).toBe("application/json")
    // Base literal stays pinned; the live wire body adds the process nonce.
    expect(HEALTH_BODY).toBe('{"status":"ok","service":"codebuddy-quota"}')
    const body = JSON.parse(res.chunks.join(""))
    expect(body.status).toBe("ok")
    expect(body.service).toBe("codebuddy-quota")
    expect(body.nonce).toBe(processNonce())
    // Stable across calls (globalThis-backed) so a probe can trust the compare.
    expect(healthBody()).toBe(res.chunks.join(""))
  })

  it("uses only listen options Node/Bun actually recognize", () => {
    // reusePort would let two processes split requests across token stores → 401.
    // reuseAddr is NOT a server.listen option (silently ignored) — do not carry
    // a field that implies Windows orphan-socket recovery it cannot deliver.
    expect(DEFAULT_LISTEN_OPTIONS).not.toHaveProperty("reusePort")
    expect(DEFAULT_LISTEN_OPTIONS).not.toHaveProperty("reuseAddr")
    expect(DEFAULT_LISTEN_OPTIONS.exclusive).toBe(false)
  })

  it("matches /health exactly, never by prefix or with a query string", async () => {
    const untouched = {
      get: () => { throw new Error("store.get must not be called for lookalikes") },
      ensureFresh: () => { throw new Error("store.ensureFresh must not be called for lookalikes") },
    } as unknown as ReturnType<typeof storeWith>
    for (const url of ["/healthz", "/health/", "/health?probe=1", "/HEALTH"]) {
      const res = resDouble()
      await handleRequest({ url, method: "GET" }, res, { store: untouched, readBody: async () => "" })
      expect(res.statusCode).toBe(404)
      expect(res.chunks.join("")).toBe("not found")
    }
  })

  it("injects headers, forces stream:true, and passes SSE through", async () => {
    let url = ""
    let headers: Record<string, string> = {}
    let body = ""
    const sse = 'data: {"choices":[]}\n\ndata: [DONE]\n\n'
    const fetchImpl = (async (u: string | URL | Request, init?: RequestInit) => {
      url = String(u)
      headers = (init?.headers ?? {}) as Record<string, string>
      body = String(init?.body ?? "")
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })
    }) as unknown as typeof fetch

    const req: ProxyRequest = { url: "/cn/v2/chat/completions", method: "POST" }
    const res = resDouble()
    await handleRequest(req, res, {
      store: storeWith(),
      fetchImpl,
      readBody: async () => JSON.stringify({ model: "m", messages: [] }),
    })
    expect(url).toBe("https://copilot.tencent.com/v2/chat/completions")
    expect(headers["x-domain"]).toBe("copilot.tencent.com")
    expect(headers["authorization"]).toBe("Bearer jwt-cn")
    expect(JSON.parse(body).stream).toBe(true)
    expect(res.headers["content-type"]).toBe("text/event-stream")
    expect(res.chunks.join("")).toContain("data: [DONE]")
  })

  it("adds the intl channel-verification headers and leading system prompt", async () => {
    let headers: Record<string, string> = {}
    let body = ""
    const fetchImpl = (async (_u: string | URL | Request, init?: RequestInit) => {
      headers = (init?.headers ?? {}) as Record<string, string>
      body = String(init?.body ?? "")
      return new Response("data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } })
    }) as unknown as typeof fetch
    const intlAuth = (): SiteAuth => ({
      id: "intl:u1", accessToken: "jwt-intl", refreshToken: "r1",
      expiresAt: Date.now() + 3_600_000, refreshExpiresAt: Date.now() + 86_400_000,
      uid: "u1", enterpriseId: null, realmDomain: "www.codebuddy.ai",
      endpoint: "https://www.codebuddy.ai", usageHost: "https://www.codebuddy.ai",
    })
    const store = createTokenStore({
      load: () => ({ accounts: { cn: [], intl: [intlAuth()] }, activeId: { cn: null, intl: "intl:u1" }, selected: "intl" }),
      persist: () => {},
    })
    await handleRequest(
      { url: "/intl/v2/chat/completions", method: "POST" },
      resDouble(),
      {
        store, fetchImpl,
        readBody: async () => JSON.stringify({ model: "m", messages: [{ role: "user", content: "Hi" }] }),
      },
    )
    expect(headers["x-conversation-id"]).toBeTruthy()
    expect(headers["x-conversation-request-id"]).toBeTruthy()
    expect(headers["x-conversation-message-id"]).toBeTruthy()
    expect(headers["x-request-id"]).toBe(headers["x-conversation-message-id"])
    expect(headers["x-app"]).toBe("cli")
    const parsed = JSON.parse(body)
    expect(parsed.messages[0]).toEqual({ role: "system", content: "You are CodeBuddy Code." })
    expect(parsed.messages[1]).toEqual({ role: "user", content: "Hi" })
  })

  it("does not turn a missing messages array into a system-only request", async () => {
    let body = ""
    const fetchImpl = (async (_u: string | URL | Request, init?: RequestInit) => {
      body = String(init?.body ?? "")
      return new Response("data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } })
    }) as unknown as typeof fetch
    await handleRequest(
      { url: "/intl/v2/chat/completions", method: "POST" },
      resDouble(),
      {
        store: storeWith("intl"),
        fetchImpl,
        readBody: async () => JSON.stringify({ model: "m" }),
      },
    )
    const parsed = JSON.parse(body)
    expect(parsed.messages).toBeUndefined()
  })

  it("detects an existing system identity anywhere and does not prepend a duplicate", async () => {
    let body = ""
    const fetchImpl = (async (_u: string | URL | Request, init?: RequestInit) => {
      body = String(init?.body ?? "")
      return new Response("data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } })
    }) as unknown as typeof fetch
    await handleRequest(
      { url: "/intl/v2/chat/completions", method: "POST" },
      resDouble(),
      {
        store: storeWith("intl"),
        fetchImpl,
        // Identity deliberately NOT first: a first-only check would prepend a duplicate.
        readBody: async () => JSON.stringify({
          model: "m",
          messages: [
            { role: "user", content: "Hi" },
            { role: "system", content: "You are CodeBuddy Code." },
          ],
        }),
      },
    )
    const parsed = JSON.parse(body)
    const identityCount = parsed.messages.filter(
      (m: { content?: unknown }) => typeof m.content === "string" && m.content.includes("CodeBuddy Code"),
    ).length
    expect(identityCount).toBe(1)
    expect(parsed.messages.length).toBe(2)
  })

  it("does not mistake an unrelated system message that merely mentions the name for the identity", async () => {
    let body = ""
    const fetchImpl = (async (_u: string | URL | Request, init?: RequestInit) => {
      body = String(init?.body ?? "")
      return new Response("data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } })
    }) as unknown as typeof fetch
    await handleRequest(
      { url: "/intl/v2/chat/completions", method: "POST" },
      resDouble(),
      {
        store: storeWith("intl"),
        fetchImpl,
        readBody: async () => JSON.stringify({
          model: "m",
          messages: [
            { role: "system", content: "Follow the CodeBuddy Code style guide when replying." },
            { role: "user", content: "Hi" },
          ],
        }),
      },
    )
    const parsed = JSON.parse(body)
    // The real identity must be injected because the unrelated system message
    // only mentions the name; a loose `includes` check would wrongly skip it.
    expect(parsed.messages[0]).toEqual({ role: "system", content: "You are CodeBuddy Code." })
    const identities = parsed.messages.filter(
      (m: { role?: string; content?: unknown }) =>
        m.role === "system" && m.content === "You are CodeBuddy Code.",
    )
    expect(identities).toHaveLength(1)
  })

  it("does not duplicate the identity when it has trailing whitespace or is an array", async () => {
    // The identity may arrive wrapped with trailing whitespace/newline, or as a
    // multimodal content array. All are semantically the identity and must not
    // get a second copy injected — but must still not match unrelated text.
    const shapes: unknown[] = [
      "You are CodeBuddy Code.\n",
      "You are CodeBuddy Code. ",
      [{ type: "text", text: "You are CodeBuddy Code." }],
    ]
    for (const content of shapes) {
      let body = ""
      const fetchImpl = (async (_u: string | URL | Request, init?: RequestInit) => {
        body = String(init?.body ?? "")
        return new Response("data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } })
      }) as unknown as typeof fetch
      await handleRequest(
        { url: "/intl/v2/chat/completions", method: "POST" },
        resDouble(),
        {
          store: storeWith("intl"),
          fetchImpl,
          readBody: async () => JSON.stringify({
            model: "m",
            messages: [{ role: "system", content }, { role: "user", content: "Hi" }],
          }),
        },
      )
      const parsed = JSON.parse(body)
      const asText = (c: unknown) =>
        typeof c === "string" ? c
        : Array.isArray(c) ? c.map((b: any) => String(b?.text ?? "")).join("")
        : ""
      const identities = parsed.messages.filter(
        (m: { role?: string; content?: unknown }) =>
          m.role === "system" && asText(m.content).trim() === "You are CodeBuddy Code.",
      )
      expect(identities).toHaveLength(1)
    }
  })

  it("does not forward content-encoding (body is already decompressed)", async () => {
    const fetchImpl = (async () =>
      new Response("data: [DONE]\n\n", {
        status: 200,
        headers: { "content-type": "text/event-stream", "content-encoding": "gzip" },
      })) as unknown as typeof fetch
    const res = resDouble()
    await handleRequest({ url: "/cn/v2/chat/completions" }, res, {
      store: storeWith(), fetchImpl, readBody: async () => "{}",
    })
    expect(res.headers["content-encoding"]).toBeUndefined()
  })

  it("passes the client abort signal through to the upstream fetch", async () => {
    const controller = new AbortController()
    let seen: AbortSignal | undefined
    const fetchImpl = (async (_u: string | URL | Request, init?: RequestInit) => {
      seen = init?.signal as AbortSignal | undefined
      return new Response('data: [DONE]\n\n', { status: 200, headers: { "content-type": "text/event-stream" } })
    }) as unknown as typeof fetch
    const req: ProxyRequest = { url: "/cn/v2/chat/completions", method: "POST" }
    await handleRequest(req, resDouble(), {
      store: storeWith(), fetchImpl, readBody: async () => "{}", signal: controller.signal,
    })
    expect(seen).toBe(controller.signal)
  })

  it("passes non-200 status and body through unchanged", async () => {
    const fetchImpl = (async () =>
      new Response('{"code":400}', { status: 400, headers: { "content-type": "application/json" } })
    ) as unknown as typeof fetch
    const req: ProxyRequest = { url: "/cn/v2/chat/completions", method: "POST" }
    const res = resDouble()
    await handleRequest(req, res, {
      store: storeWith(),
      fetchImpl,
      readBody: async () => "{}",
    })
    expect(res.statusCode).toBe(400)
    expect(res.chunks.join("")).toContain('"code":400')
  })

  it("logs an actionable hint on upstream 401/403 (stale first-instance credential)", async () => {
    for (const status of [401, 403]) {
      const logs: string[] = []
      const fetchImpl = (async () =>
        new Response("unauthorized", { status, headers: { "content-type": "text/plain" } })
      ) as unknown as typeof fetch
      const res = resDouble()
      await handleRequest({ url: "/cn/v2/chat/completions", method: "POST" }, res, {
        store: storeWith(), fetchImpl, log: (s) => logs.push(s),
        readBody: async () => "{}",
      })
      expect(res.statusCode).toBe(status) // response passes through unchanged
      expect(logs.some((l) => l.includes("401") || l.includes("403"))).toBe(true)
      expect(logs.some((l) => /re-?login|restart|reopen|stale/i.test(l))).toBe(true)
    }
  })

  it("normalizes an upstream CodeBuddy chat error while keeping the status", async () => {
    const payload = JSON.stringify({
      code: 6004,
      msg: "usage exceeds frequency limit",
      requestId: "rid-1",
    })
    const fetchImpl = (async () =>
      new Response(payload, {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "3600" },
      })
    ) as unknown as typeof fetch
    const res = resDouble()
    await handleRequest({ url: "/intl/v2/chat/completions", method: "POST" }, res, {
      store: storeWith("intl"), fetchImpl, readBody: async () => "{}",
    })
    expect(res.statusCode).toBe(429)
    expect(JSON.parse(res.chunks.join(""))).toEqual({
      error: {
        message: "usage exceeds frequency limit",
        type: "rate_limit_exceeded",
        code: "6004",
        request_id: "rid-1",
      },
    })
    // Normalizing the body must not drop retry hints: OpenCode schedules its backoff from them.
    expect(res.headers["retry-after"]).toBe("3600")
  })

  it("records a normal 429 against the active account, but passes a quota-exhaustion 429 through without recording", async () => {
    const recorded: Array<{ site: string; accountId: string; model: string }> = []
    const rateLimitStore = {
      record(site: string, accountId: string, model: string) { recorded.push({ site, accountId, model }) },
      list: () => [],
      clear: () => {},
    }
    // Plain JSON chat request so `chatModel` is parsed from the body.
    const readBody = async () => JSON.stringify({ model: "m", messages: [] })

    const normal = JSON.stringify({ code: 6004, msg: "usage exceeds frequency limit" })
    const fetchNormal = (async () =>
      new Response(normal, { status: 429, headers: { "content-type": "application/json" } })
    ) as unknown as typeof fetch
    const resNormal = resDouble()
    await handleRequest({ url: "/cn/v2/chat/completions", method: "POST" }, resNormal, {
      store: storeWith("cn"), fetchImpl: fetchNormal, readBody, rateLimitStore,
    })
    expect(resNormal.statusCode).toBe(429)
    expect(recorded).toEqual([{ site: "cn", accountId: "cn:u1", model: "m" }])

    // The exact user-observed exhausted-balance payload: 429, but NOT a model
    // frequency limit. Must pass through unchanged and add no rate-limit entry.
    const exhausted = JSON.stringify({
      error: {
        data: {
          code: 14018,
          msg: "额度已用尽，请访问以下链接，购买加量包以获取更多额度：https://www.codebuddy.cn/profile/usage ",
          requestId: "43e89dade2ed0f204c0a041f749dfc68",
        },
      },
    })
    const fetchExhausted = (async () =>
      new Response(exhausted, { status: 429, headers: { "content-type": "application/json" } })
    ) as unknown as typeof fetch
    const resExhausted = resDouble()
    await handleRequest({ url: "/cn/v2/chat/completions", method: "POST" }, resExhausted, {
      store: storeWith("cn"), fetchImpl: fetchExhausted, readBody, rateLimitStore,
    })
    expect(resExhausted.statusCode).toBe(429)
    // Body is an already-openai-shaped error, so it passes through verbatim.
    expect(resExhausted.chunks.join("")).toBe(exhausted)
    // No new record for the quota-exhaustion case.
    expect(recorded).toEqual([{ site: "cn", accountId: "cn:u1", model: "m" }])
  })

  it("drops content-encoding from a normalized error while keeping retry-after", async () => {
    const payload = JSON.stringify({ code: 6004, msg: "usage exceeds frequency limit" })
    const fetchImpl = (async () =>
      new Response(payload, {
        status: 429,
        headers: {
          "content-type": "application/problem+json",
          "content-encoding": "gzip",
          "retry-after": "3600",
        },
      })
    ) as unknown as typeof fetch
    const res = resDouble()
    await handleRequest({ url: "/intl/v2/chat/completions", method: "POST" }, res, {
      store: storeWith("intl"), fetchImpl, readBody: async () => "{}",
    })
    expect(res.statusCode).toBe(429)
    // undici already decoded the body; forwarding the gzip header would make a
    // strict client gunzip plain JSON a second time.
    expect(res.headers["content-encoding"]).toBeUndefined()
    expect(res.headers["retry-after"]).toBe("3600")
    expect(JSON.parse(res.chunks.join("")).error.message).toBe("usage exceeds frequency limit")
  })

  it("leaves an already OpenAI-shaped upstream error body untouched", async () => {
    const payload = JSON.stringify({ error: { message: "already openai" } })
    const fetchImpl = (async () =>
      new Response(payload, { status: 429, headers: { "content-type": "application/json" } })
    ) as unknown as typeof fetch
    const res = resDouble()
    await handleRequest({ url: "/cn/v2/chat/completions", method: "POST" }, res, {
      store: storeWith(), fetchImpl, readBody: async () => "{}",
    })
    expect(res.statusCode).toBe(429)
    expect(res.chunks.join("")).toBe(payload)
  })

  it("does not rewrite an embeddings error body", async () => {
    const payload = JSON.stringify({ code: 6004, msg: "usage exceeds frequency limit" })
    const fetchImpl = (async () =>
      new Response(payload, { status: 429, headers: { "content-type": "application/json" } })
    ) as unknown as typeof fetch
    const res = resDouble()
    await handleRequest({ url: "/cn/v2/embeddings", method: "POST" }, res, {
      store: storeWith(), fetchImpl, readBody: async () => JSON.stringify({ model: "bge-m3", input: "hi" }),
    })
    expect(res.statusCode).toBe(429)
    expect(res.chunks.join("")).toBe(payload)
  })

  it("aggregates SSE into one JSON body when the client asks for stream:false", async () => {
    const sse = [
      'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":""}],"usage":null}\n\n',
      'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}\n\n',
      "data: [DONE]\n\n",
    ].join("")
    const fetchImpl = (async () =>
      new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })
    ) as unknown as typeof fetch
    const res = resDouble()
    await handleRequest({ url: "/cn/v2/chat/completions", method: "POST" }, res, {
      store: storeWith(), fetchImpl,
      readBody: async () => JSON.stringify({ model: "m", messages: [], stream: false }),
    })
    expect(res.headers["content-type"]).toBe("application/json")
    const body = JSON.parse(res.chunks.join(""))
    expect(body.object).toBe("chat.completion")
    expect(body.choices[0].message.content).toBe("hi")
    expect(body.choices[0].finish_reason).toBe("stop")
  })

  it("still forces stream:true upstream even when the client asked for stream:false", async () => {
    let sent = ""
    const fetchImpl = (async (_u: string | URL | Request, init?: RequestInit) => {
      sent = String(init?.body ?? "")
      return new Response("data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } })
    }) as unknown as typeof fetch
    await handleRequest({ url: "/cn/v2/chat/completions", method: "POST" }, resDouble(), {
      store: storeWith(), fetchImpl,
      readBody: async () => JSON.stringify({ model: "m", messages: [], stream: false }),
    })
    expect(JSON.parse(sent).stream).toBe(true)
  })

  it("forwards an embeddings request without injecting stream", async () => {
    let body = ""
    let headers: Record<string, string> = {}
    const payload = '{"data":[{"embedding":[0.1,0.2],"index":0}],"model":"bge-m3"}'
    const fetchImpl = (async (_u: string | URL | Request, init?: RequestInit) => {
      body = String(init?.body ?? "")
      headers = (init?.headers ?? {}) as Record<string, string>
      return new Response(payload, { status: 200, headers: { "content-type": "application/json" } })
    }) as unknown as typeof fetch
    const res = resDouble()
    await handleRequest({ url: "/cn/v2/embeddings", method: "POST" }, res, {
      store: storeWith(), fetchImpl,
      readBody: async () => JSON.stringify({ model: "bge-m3", input: "hello" }),
    })
    expect(JSON.parse(body)).toEqual({ model: "bge-m3", input: "hello" })
    // `apiHeaders` emits `Accept` (capital A), so the lowercase key alone would
    // let a regression that injects `text/event-stream` pass unnoticed.
    expect(headers.Accept).toBeUndefined()
    expect(headers["accept"]).toBeUndefined()
    expect(res.statusCode).toBe(200)
    expect(res.chunks.join("")).toBe(payload)
  })

  it("serves Xenova/bge-m3 locally and never reaches fetch", async () => {
    let called = false
    const fetchImpl = (async () => {
      called = true
      return new Response("{}", { status: 500 })
    }) as unknown as typeof fetch
    const res = resDouble()
    await handleRequest({ url: "/cn/v2/embeddings", method: "POST" }, res, {
      store: storeWith(), fetchImpl,
      readBody: async () => JSON.stringify({ model: "Xenova/bge-m3", input: ["a", "b"] }),
      local: {
        dimension: 1024,
        async embed(inputs: string[]) { return inputs.map(() => new Array(1024).fill(0.1)) },
      },
    })
    expect(called).toBe(false)
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.chunks.join(""))
    expect(body.object).toBe("list")
    expect(body.model).toBe("Xenova/bge-m3")
    expect(body.data).toHaveLength(2)
    expect(body.data[0].embedding).toHaveLength(1024)
  })

  it("passes a cloud bge-m3 body through with a one-shot readBody", async () => {
    // readBody is a seam and need not be replayable, so it must be read exactly once.
    let reads = 0
    let body = ""
    const payload = '{"data":[{"embedding":[0.1,0.2],"index":0}],"model":"bge-m3"}'
    const fetchImpl = (async (_u: string | URL | Request, init?: RequestInit) => {
      body = String(init?.body ?? "")
      return new Response(payload, { status: 200, headers: { "content-type": "application/json" } })
    }) as unknown as typeof fetch
    const res = resDouble()
    await handleRequest({ url: "/cn/v2/embeddings", method: "POST" }, res, {
      store: storeWith(), fetchImpl,
      readBody: async () => {
        reads += 1
        if (reads > 1) throw new Error("readBody called twice")
        return JSON.stringify({ model: "bge-m3", input: "hello" })
      },
    })
    expect(reads).toBe(1)
    expect(JSON.parse(body)).toEqual({ model: "bge-m3", input: "hello" })
    expect(res.chunks.join("")).toBe(payload)
  })

  it("routes by configured local mode with an arbitrary body model id", async () => {
    // The configured mode, not the body model id, decides local-vs-cloud. The
    // body model is only an identifier and must be echoed back on the wire.
    let embeddedInputs: string[] | null = null
    let called = false
    const fetchImpl = (async () => {
      called = true
      return new Response("{}", { status: 500 })
    }) as unknown as typeof fetch
    const res = resDouble()
    await handleRequest({ url: "/cn/v2/embeddings", method: "POST" }, res, {
      store: storeWith(), fetchImpl,
      readBody: async () => JSON.stringify({ model: "anything", input: ["a", "b"] }),
      embeddingMode: "local",
      local: {
        dimension: 1024,
        async embed(inputs: string[]) {
          embeddedInputs = inputs
          return inputs.map(() => new Array(1024).fill(0.1))
        },
      },
    })
    expect(called).toBe(false)
    expect(embeddedInputs as string[] | null).toEqual(["a", "b"])
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.chunks.join(""))
    expect(body.object).toBe("list")
    expect(body.model).toBe("anything")
    expect(body.data).toHaveLength(2)
    expect(body.data[0].embedding).toHaveLength(1024)
  })

  it("routes by configured cloud mode even with a Xenova/ body model", async () => {
    // A local-prefixed body id must not short-circuit to the local embedder when
    // configuration says cloud; the body is forwarded unchanged.
    let embedded = false
    let sent = ""
    const payload = '{"data":[{"embedding":[0.1,0.2],"index":0}],"model":"Xenova/bge-m3"}'
    const fetchImpl = (async (_u: string | URL | Request, init?: RequestInit) => {
      sent = String(init?.body ?? "")
      return new Response(payload, { status: 200, headers: { "content-type": "application/json" } })
    }) as unknown as typeof fetch
    const res = resDouble()
    await handleRequest({ url: "/cn/v2/embeddings", method: "POST" }, res, {
      store: storeWith(), fetchImpl,
      readBody: async () => JSON.stringify({ model: "Xenova/bge-m3", input: "hello" }),
      embeddingMode: "cloud",
      local: {
        dimension: 1024,
        async embed() { embedded = true; return [new Array(1024).fill(0)] },
      },
    })
    expect(embedded).toBe(false)
    expect(JSON.parse(sent)).toEqual({ model: "Xenova/bge-m3", input: "hello" })
    expect(res.statusCode).toBe(200)
    expect(res.chunks.join("")).toBe(payload)
  })

  it("keeps the legacy prefix routing when no mode is injected", async () => {
    // Callers that pass no embeddingMode keep the old contract: Xenova/* stays
    // local, everything else goes upstream.
    const localEmbedder = {
      dimension: 1024,
      async embed(inputs: string[]) { return inputs.map(() => new Array(1024).fill(0.1)) },
    }
    let fetched = false
    let sent = ""
    const fetchImpl = (async (_u: string | URL | Request, init?: RequestInit) => {
      fetched = true
      sent = String(init?.body ?? "")
      return new Response('{"data":[]}', { status: 200, headers: { "content-type": "application/json" } })
    }) as unknown as typeof fetch

    const localRes = resDouble()
    await handleRequest({ url: "/cn/v2/embeddings", method: "POST" }, localRes, {
      store: storeWith(), fetchImpl,
      readBody: async () => JSON.stringify({ model: "Xenova/bge-m3", input: "a" }),
      local: localEmbedder,
    })
    expect(fetched).toBe(false)
    expect(localRes.statusCode).toBe(200)
    expect(JSON.parse(localRes.chunks.join("")).model).toBe("Xenova/bge-m3")

    const cloudRes = resDouble()
    await handleRequest({ url: "/cn/v2/embeddings", method: "POST" }, cloudRes, {
      store: storeWith(), fetchImpl,
      readBody: async () => JSON.stringify({ model: "bge-m3", input: "a" }),
      local: localEmbedder,
    })
    expect(fetched).toBe(true)
    expect(JSON.parse(sent)).toEqual({ model: "bge-m3", input: "a" })
    expect(cloudRes.statusCode).toBe(200)
  })

  it("reuses the process-wide pipeline for local requests that inject no embedder", async () => {
    // Production passes no `deps.local`, so every request calls `createLocalEmbedder()`.
    // The memo is process-wide, so a seeded build must be reused, not rebuilt.
    resetLocalEmbedderForTests()
    try {
      let builds = 0
      await createLocalEmbedder(async () => {
        builds += 1
        return { dimension: 1024, embed: async (inputs) => inputs.map(() => new Array(1024).fill(0)) }
      }).embed(["warm"])

      let called = false
      const fetchImpl = (async () => {
        called = true
        return new Response("{}", { status: 500 })
      }) as unknown as typeof fetch
      for (const input of ["a", "b"]) {
        const res = resDouble()
        await handleRequest({ url: "/cn/v2/embeddings", method: "POST" }, res, {
          store: storeWith(), fetchImpl,
          readBody: async () => JSON.stringify({ model: "Xenova/bge-m3", input }),
        })
        expect(res.statusCode).toBe(200)
        expect(JSON.parse(res.chunks.join("")).data).toHaveLength(1)
      }
      expect(builds).toBe(1)
      expect(called).toBe(false)
    } finally {
      // Leave no fake pipeline behind for the other cases.
      resetLocalEmbedderForTests()
    }
  })

  it("builds the lazy local fallback with the configured model id", async () => {
    const seen: (string | undefined)[] = []
    const local = { dimension: 1024, embed: async (inputs: string[]) => inputs.map(() => new Array(1024).fill(0)) }
    const res = resDouble()
    await handleRequest({ url: "/cn/v2/embeddings", method: "POST" }, res, {
      store: storeWith(),
      readBody: async () => JSON.stringify({ model: "anything", input: "a" }),
      embeddingMode: "local",
      localEmbeddingModel: "Xenova/other-model",
      createLocalEmbedder: (modelId) => { seen.push(modelId); return local },
    })
    expect(seen).toEqual(["Xenova/other-model"])
    expect(res.statusCode).toBe(200)
  })

  it("keeps the legacy lazy fallback on the default model id", async () => {
    const seen: (string | undefined)[] = []
    const local = { dimension: 1024, embed: async (inputs: string[]) => inputs.map(() => new Array(1024).fill(0)) }
    const res = resDouble()
    await handleRequest({ url: "/cn/v2/embeddings", method: "POST" }, res, {
      store: storeWith(),
      readBody: async () => JSON.stringify({ model: "Xenova/bge-m3", input: "a" }),
      createLocalEmbedder: (modelId) => { seen.push(modelId); return local },
    })
    expect(seen).toEqual([undefined])
    expect(res.statusCode).toBe(200)
  })

  it("serves a local embedding without an account and never reaches fetch", async () => {
    // Local embeddings cost no quota, so a logged-out gateway must still answer.
    let called = false
    const fetchImpl = (async () => {
      called = true
      return new Response("{}", { status: 500 })
    }) as unknown as typeof fetch
    const res = resDouble()
    const storeless = createTokenStore({
      load: () => ({ accounts: { cn: [], intl: [] }, activeId: { cn: null, intl: null }, selected: "cn" }),
      persist: () => {},
    })
    await handleRequest({ url: "/cn/v2/embeddings", method: "POST" }, res, {
      store: storeless, fetchImpl,
      readBody: async () => JSON.stringify({ model: "Xenova/bge-m3", input: "a" }),
      local: { dimension: 1024, async embed(inputs: string[]) { return inputs.map(() => new Array(1024).fill(0)) } },
    })
    expect(called).toBe(false)
    expect(res.statusCode).toBe(200)
  })

  it("forwards a token-array embeddings body for a cloud model instead of failing it", async () => {
    // Token arrays are a legal OpenAI input shape; only the local embedder cannot
    // take them. They must still reach the cloud, unchanged.
    let sent = ""
    const fetchImpl = (async (_u: string | URL | Request, init?: RequestInit) => {
      sent = String(init?.body ?? "")
      return new Response('{"data":[]}', { status: 200, headers: { "content-type": "application/json" } })
    }) as unknown as typeof fetch
    const res = resDouble()
    await handleRequest({ url: "/cn/v2/embeddings", method: "POST" }, res, {
      store: storeWith(), fetchImpl,
      readBody: async () => JSON.stringify({ model: "bge-m3", input: [1, 2, 3] }),
    })
    expect(JSON.parse(sent)).toEqual({ model: "bge-m3", input: [1, 2, 3] })
    expect(res.statusCode).toBe(200)
  })

  it("answers a logged-out cloud bge-m3 call with the same 503 the models route uses", async () => {
    // The local branch answers without an account because it costs no quota; a
    // cloud call does need one, and used to surface as an opaque empty 500.
    let called = false
    const fetchImpl = (async () => {
      called = true
      return new Response("{}", { status: 500 })
    }) as unknown as typeof fetch
    const storeless = createTokenStore({
      load: () => ({ accounts: { cn: [], intl: [] }, activeId: { cn: null, intl: null }, selected: "cn" }),
      persist: () => {},
    })
    const res = resDouble()
    await handleRequest({ url: "/cn/v2/embeddings", method: "POST" }, res, {
      store: storeless, fetchImpl,
      readBody: async () => JSON.stringify({ model: "bge-m3", input: "hello" }),
    })
    expect(called).toBe(false)
    expect(res.statusCode).toBe(503)
    expect(JSON.parse(res.chunks.join("")).error.code).toBe("no_account")
  })

  it("serves GET /v2/models locally without touching upstream", async () => {
    let called = false
    const fetchImpl = (async () => {
      called = true
      return new Response("{}", { status: 500 })
    }) as unknown as typeof fetch
    const res = resDouble()
    await handleRequest({ url: "/cn/v2/models", method: "GET" }, res, {
      store: storeWith(), fetchImpl, readBody: async () => "",
      models: async () => ({
        object: "list",
        data: [{ id: "hy4std", object: "model", created: 0, owned_by: "codebuddy-cn" }],
      }),
    })
    expect(called).toBe(false)
    expect(JSON.parse(res.chunks.join(""))).toEqual({
      object: "list",
      data: [{ id: "hy4std", object: "model", created: 0, owned_by: "codebuddy-cn" }],
    })
  })

  it("returns an OpenAI-shaped 501 when no model source is wired", async () => {
    const res = resDouble()
    await handleRequest({ url: "/cn/v2/models", method: "GET" }, res, {
      store: storeWith(), readBody: async () => "",
    })
    expect(res.statusCode).toBe(501)
    expect(JSON.parse(res.chunks.join("")).error).toBeDefined()
  })

  it("returns an OpenAI-shaped 503 when the site has no account", async () => {
    const store = createTokenStore({
      load: () => ({
        accounts: { cn: [], intl: [] }, activeId: { cn: null, intl: null }, selected: "cn",
      }),
      persist: () => {},
    })
    let called = false
    const fetchImpl = (async () => {
      called = true
      return new Response("{}", { status: 200 })
    }) as unknown as typeof fetch
    const res = resDouble()
    await handleRequest({ url: "/cn/v2/models", method: "GET" }, res, {
      store, fetchImpl, readBody: async () => "",
      models: async () => ({ object: "list", data: [] }),
    })
    expect(called).toBe(false)
    expect(res.statusCode).toBe(503)
    expect(JSON.parse(res.chunks.join(""))).toEqual({
      error: { message: "no account for cn", type: "service_unavailable", code: "no_account" },
    })
  })

  it("returns an OpenAI-shaped 502 when the model source fails", async () => {
    const res = resDouble()
    await handleRequest({ url: "/cn/v2/models", method: "GET" }, res, {
      store: storeWith(), readBody: async () => "",
      models: async () => { throw new Error("catalog HTTP 500") },
    })
    expect(res.statusCode).toBe(502)
    expect(JSON.parse(res.chunks.join("")).error.type).toBe("bad_gateway")
  })

  it("returns an OpenAI-shaped 503 for a cloud embedding with no account", async () => {
    // The local branch serves a logged-out gateway; the cloud `bge-m3` must say
    // so in an envelope too instead of rejecting out of `handleRequest` (which
    // `createProxy` would turn into an opaque empty 500).
    let called = false
    const fetchImpl = (async () => {
      called = true
      return new Response("{}", { status: 200 })
    }) as unknown as typeof fetch
    const storeless = createTokenStore({
      load: () => ({ accounts: { cn: [], intl: [] }, activeId: { cn: null, intl: null }, selected: "cn" }),
      persist: () => {},
    })
    const res = resDouble()
    await handleRequest({ url: "/cn/v2/embeddings", method: "POST" }, res, {
      store: storeless, fetchImpl,
      readBody: async () => JSON.stringify({ model: "bge-m3", input: "hello" }),
    })
    expect(called).toBe(false)
    expect(res.statusCode).toBe(503)
    expect(JSON.parse(res.chunks.join(""))).toEqual({
      error: { message: "no account for cn", type: "service_unavailable", code: "no_account" },
    })
  })

  it("still aggregates when the chat URL carries a query string", async () => {
    // The gate used `req.url.endsWith("/chat/completions")`, which a `?foo=1`
    // defeats: the client would get raw SSE from a `stream:false` request.
    const sse = [
      'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":"stop"}],"usage":null}\n\n',
      "data: [DONE]\n\n",
    ].join("")
    const fetchImpl = (async () =>
      new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })
    ) as unknown as typeof fetch
    const res = resDouble()
    await handleRequest({ url: "/cn/v2/chat/completions?foo=1", method: "POST" }, res, {
      store: storeWith(), fetchImpl,
      readBody: async () => JSON.stringify({ model: "m", messages: [], stream: false }),
    })
    expect(res.headers["content-type"]).toBe("application/json")
    const body = JSON.parse(res.chunks.join(""))
    expect(body.object).toBe("chat.completion")
    expect(body.choices[0].message.content).toBe("hi")
  })

  it("injects Accept: text/event-stream on a chat request", async () => {
    // The embeddings case asserts the header is absent; this proves the same
    // assertion is meaningful by showing the chat branch does set it.
    let headers: Record<string, string> = {}
    const fetchImpl = (async (_u: string | URL | Request, init?: RequestInit) => {
      headers = (init?.headers ?? {}) as Record<string, string>
      return new Response("data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } })
    }) as unknown as typeof fetch
    await handleRequest({ url: "/cn/v2/chat/completions", method: "POST" }, resDouble(), {
      store: storeWith(), fetchImpl,
      readBody: async () => JSON.stringify({ model: "m", messages: [] }),
    })
    expect(headers.Accept).toBe("text/event-stream")
  })

  it("does not treat a lookalike path as chat/completions", async () => {
    // A prefix test would accept `chat/completionsXYZ` and inject the SSE Accept.
    let headers: Record<string, string> = {}
    const fetchImpl = (async (_u: string | URL | Request, init?: RequestInit) => {
      headers = (init?.headers ?? {}) as Record<string, string>
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
    }) as unknown as typeof fetch
    await handleRequest({ url: "/cn/v2/chat/completionsXYZ", method: "POST" }, resDouble(), {
      store: storeWith(), fetchImpl,
      readBody: async () => JSON.stringify({ model: "m", messages: [] }),
    })
    expect(headers.Accept).toBeUndefined()
  })

  it("stops aggregating and cancels the upstream body once the client aborts", async () => {
    // A non-streaming client that disconnects must not still pay for the whole
    // completion, so the aggregate reader has to honour `deps.signal`.
    const controller = new AbortController()
    let pulls = 0
    let cancelled = false
    const encoder = new TextEncoder()
    const sseBody = new ReadableStream<Uint8Array>({
      pull(c) {
        pulls += 1
        if (pulls === 1) {
          c.enqueue(encoder.encode('data: {"id":"c1","choices":[{"index":0,"delta":{"content":"hi"}}]}\n\n'))
          controller.abort() // the client walks away mid-stream
          return
        }
        c.enqueue(encoder.encode('data: {"id":"c1","choices":[{"index":0,"delta":{"content":" more"}}]}\n\n'))
        c.close()
      },
      cancel() { cancelled = true },
    })
    const fetchImpl = (async () =>
      new Response(sseBody, { status: 200, headers: { "content-type": "text/event-stream" } })
    ) as unknown as typeof fetch
    const res = resDouble()
    await handleRequest({ url: "/cn/v2/chat/completions", method: "POST" }, res, {
      store: storeWith(), fetchImpl, signal: controller.signal,
      readBody: async () => JSON.stringify({ model: "m", messages: [], stream: false }),
    })
    expect(cancelled).toBe(true)
    expect(pulls).toBe(1)
    // Nothing is written: the response was ended without a body.
    expect(res.chunks.join("")).toBe("")
    expect(res.headers["content-type"]).toBeUndefined()
  })

  it("rejects a local embedding batch over the input cap", async () => {
    let embedded = false
    const res = resDouble()
    await handleRequest({ url: "/cn/v2/embeddings", method: "POST" }, res, {
      store: storeWith(),
      readBody: async () => JSON.stringify({ model: "Xenova/bge-m3", input: new Array(65).fill("a") }),
      local: {
        dimension: 1024,
        async embed(inputs: string[]) { embedded = true; return inputs.map(() => new Array(1024).fill(0)) },
      },
    })
    expect(embedded).toBe(false)
    expect(res.statusCode).toBe(400)
    expect(JSON.parse(res.chunks.join("")).error.code).toBe("invalid_input")
  })

  it("rejects a local embedding input over the character cap", async () => {
    let embedded = false
    const res = resDouble()
    await handleRequest({ url: "/cn/v2/embeddings", method: "POST" }, res, {
      store: storeWith(),
      readBody: async () => JSON.stringify({ model: "Xenova/bge-m3", input: "a".repeat(20_001) }),
      local: {
        dimension: 1024,
        async embed(inputs: string[]) { embedded = true; return inputs.map(() => new Array(1024).fill(0)) },
      },
    })
    expect(embedded).toBe(false)
    expect(res.statusCode).toBe(400)
    expect(JSON.parse(res.chunks.join("")).error.code).toBe("invalid_input")
  })

  it("returns 502 embedding_failed when the local embed times out", async () => {
    const res = resDouble()
    await handleRequest({ url: "/cn/v2/embeddings", method: "POST" }, res, {
      store: storeWith(),
      readBody: async () => JSON.stringify({ model: "Xenova/bge-m3", input: "a" }),
      embeddingTimeoutMs: 5,
      // Never settles: models a pipeline stuck in compute on the event loop.
      local: { dimension: 1024, embed: () => new Promise<number[][]>(() => {}) },
    })
    expect(res.statusCode).toBe(502)
    expect(JSON.parse(res.chunks.join("")).error.code).toBe("embedding_failed")
  })

  it("returns 502 embedding_failed for a wrong-width local vector", async () => {
    const res = resDouble()
    await handleRequest({ url: "/cn/v2/embeddings", method: "POST" }, res, {
      store: storeWith(),
      readBody: async () => JSON.stringify({ model: "Xenova/bge-m3", input: "a" }),
      // The double declares 1024 and returns 8; the response would otherwise
      // advertise a dimension the caller's index cannot hold.
      local: { dimension: 1024, async embed() { return [new Array(8).fill(0)] } },
    })
    expect(res.statusCode).toBe(502)
    expect(JSON.parse(res.chunks.join("")).error).toEqual({
      message: "failed to compute the embedding locally", type: "bad_gateway", code: "embedding_failed",
    })
  })

  it("rejects a mixed string/token-array input instead of embedding garbage", async () => {
    // `["a", ["b"]]` used to pass the array check and reach the extractor, where
    // the inner array was read as vocabulary ids.
    let embedded = false
    const res = resDouble()
    await handleRequest({ url: "/cn/v2/embeddings", method: "POST" }, res, {
      store: storeWith(),
      readBody: async () => JSON.stringify({ model: "Xenova/bge-m3", input: ["a", ["b"]] }),
      local: {
        dimension: 1024,
        async embed(inputs: string[]) { embedded = true; return inputs.map(() => new Array(1024).fill(0)) },
      },
    })
    expect(embedded).toBe(false)
    expect(res.statusCode).toBe(400)
    expect(JSON.parse(res.chunks.join("")).error.code).toBe("invalid_input")
  })
})

describe("createProxy listen options", () => {
  it("removes the temporary error listener after a successful bind", async () => {
    const proto = Server.prototype as unknown as {
      once: (...args: any[]) => any
      removeListener: (...args: any[]) => any
      listen: (...args: any[]) => any
    }
    const origOnce = proto.once
    const origRemove = proto.removeListener
    const origListen = proto.listen
    let removedError = false
    proto.listen = function (...args: any[]) {
      const callback = args[args.length - 1]
      if (typeof callback === "function") callback()
      return this
    }
    proto.once = function (event: string, ...rest: any[]) {
      if (event === "error") {
        return origOnce.call(this, event, ...rest)
      }
      return origOnce.call(this, event, ...rest)
    }
    proto.removeListener = function (event: string, ...rest: any[]) {
      if (event === "error") removedError = true
      return origRemove.call(this, event, ...rest)
    }
    try {
      const store = createTokenStore({
        load: () => ({ accounts: { cn: [], intl: [] }, activeId: { cn: null, intl: null }, selected: "cn" }),
        persist: () => {},
      })
      await createProxy({ store }).start(47832)
      expect(removedError).toBe(true) // temp reject listener was cleaned up
    } finally {
      proto.listen = origListen
      proto.once = origOnce
      proto.removeListener = origRemove
    }
  })

  it("uses hardened defaults and lets injected options override them", async () => {
    // Assert the exact object handed to server.listen without binding a real
    // socket: connectivity is covered by proxy.socket.test.ts, and sharing a
    // port is OS-dependent, so the options themselves are the stable seam.
    const proto = Server.prototype as unknown as { listen: (...args: any[]) => any }
    const original = proto.listen
    const calls: unknown[][] = []
    proto.listen = function (...args: any[]) {
      calls.push(args)
      const callback = args[args.length - 1]
      if (typeof callback === "function") callback()
      return this
    }
    try {
      const port = 47831
      const store = createTokenStore({
        load: () => ({ accounts: { cn: [], intl: [] }, activeId: { cn: null, intl: null }, selected: "cn" }),
        persist: () => {},
      })
      await createProxy({ store }).start(port)
      expect(calls[0]?.[0]).toEqual({ port, host: "127.0.0.1", exclusive: false })

      await createProxy({ store, listenOptions: { exclusive: true } }).start(port)
      expect(calls[1]?.[0]).toEqual({ port, host: "127.0.0.1", exclusive: true })
    } finally {
      proto.listen = original
    }
  })
})
