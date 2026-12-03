import { describe, expect, it } from "bun:test"
import { makeRpcHandlers } from "./src/server/rpc-handlers"
import { DEFAULT_CONFIG } from "./src/server/config"
import type { TokenStore, TokenCache } from "./src/server/token-store"
import type { QuotaSource, Reading } from "./src/server/quota-source"
import type { RateLimitStore } from "./src/server/rate-limit-store"
import type { Site } from "./src/shared"

const reading = (): Reading => ({
  remaining: 100, used: 10, total: 110,
  cycleStart: null, cycleEnd: null, resetAt: null,
  fetchedAt: "2026-11-20T00:00:00.000Z", stale: false, error: null, cached: false, ageSeconds: 0,
})

const emptyCache = (selected: Site = "cn"): TokenCache => ({
  accounts: { cn: [], intl: [] },
  activeId: { cn: null, intl: null },
  selected,
})

import type { SiteAuth } from "./src/server/login"

const validAuth = (site: Site): SiteAuth => ({
  id: `${site}:u1`, accessToken: "a", refreshToken: "r",
  expiresAt: Date.now() + 3_600_000, refreshExpiresAt: Date.now() + 86_400_000,
  uid: "u1", enterpriseId: null, realmDomain: site === "cn" ? "www.codebuddy.cn" : "www.codebuddy.ai",
  endpoint: site === "cn" ? "https://copilot.tencent.com" : "https://www.codebuddy.ai",
  usageHost: site === "cn" ? "https://www.codebuddy.cn" : "https://www.codebuddy.ai",
})

type FakeStore = TokenStore & {
  _selects: Site[]
  _cache: () => TokenCache
  _setFailed: (s: Site, v: boolean) => void
}

function fakeStore(opts: {
  onSelect?: (s: Site) => void
  onArchive?: () => void
  failedBefore?: Partial<Record<Site, boolean>>
  withAccount?: Site
} = {}): FakeStore {
  let cache = emptyCache()
  if (opts.withAccount) {
    const a = validAuth(opts.withAccount)
    cache = {
      ...cache,
      accounts: { ...cache.accounts, [opts.withAccount]: [a] },
      activeId: { ...cache.activeId, [opts.withAccount]: a.id },
    }
  }
  const failed: Record<Site, boolean> = { cn: false, intl: false, ...opts.failedBefore }
  return {
    select: (s) => { opts.onSelect?.(s); if (cache.selected !== s) cache = { ...cache, selected: s } },
    all: () => cache,
    refreshFailed: (s) => failed[s],
    archive: opts.onArchive ?? (() => {}),
    get: () => null,
    activeAccount: () => null,
    ensureFresh: async () => { throw new Error("unused") },
    _selects: [],
    _cache: () => cache,
    _setFailed: (s, v) => { failed[s] = v },
  }
}

function fakeSource(opts: {
  signalSeen?: (s: AbortSignal) => void
  onRead?: () => void
  onClearFailure?: (s: Site) => void
} = {}) {
  return {
    read: async (_site: Site, signal?: AbortSignal) => {
      if (signal) opts.signalSeen?.(signal)
      opts.onRead?.()
      return reading()
    },
    clearFailure: (s: Site) => opts.onClearFailure?.(s),
  } as unknown as QuotaSource
}

describe("RPC handler assembly", () => {
  it("config returns the configured refreshMinutes", async () => {
    const handlers = makeRpcHandlers({
      store: fakeStore(),
      source: fakeSource(),
      log: () => {},
      refreshMinutes: 7,
    })
    expect(await handlers.config()).toEqual({ refreshMinutes: 7 })
  })

  it("config defaults refreshMinutes to 10 when not configured", async () => {
    const handlers = makeRpcHandlers({ store: fakeStore(), source: fakeSource(), log: () => {} })
    expect(await handlers.config()).toEqual({ refreshMinutes: 10 })
  })

  it("persists an explicitly requested site (B2 wiring)", async () => {
    let selected: Site | null = null as Site | null
    const store = fakeStore({ onSelect: (s) => { selected = s } })
    const handlers = makeRpcHandlers({ store, source: fakeSource(), log: () => {} })
    await handlers.read({ site: "intl" }, { signal: new AbortController().signal })
    expect(selected).toBe("intl")
    expect(store._cache().selected).toBe("intl")
  })

  it("renders availability from the cache AFTER the read, not a stale verdict (H1)", async () => {
    // Stale session: refresh failed -> site-state marks it unavailable.
    const store = fakeStore({ failedBefore: { cn: true }, withAccount: "cn" })
    const source = fakeSource({ onRead: () => store._setFailed("cn", false) }) // refresh succeeds during read
    const handlers = makeRpcHandlers({ store, source, log: () => {} })
    const out = await handlers.read({ site: "cn" }, { signal: new AbortController().signal })
    expect(out.ok).toBe(true)
    expect(out.sites.find((s) => s.site === "cn")?.available).toBe(true) // H1: not "needs login"
  })

  it("exposes rate limits for the requested site, projected to the 4-field wire shape", async () => {
    const rateLimitStore: RateLimitStore = {
      record: () => {}, clear: () => {},
      list: (site) => [
        {
          site, model: "deepseek-v4-pro", message: "rate limited", unlockAt: 123,
          retryAfter: "120", at: 1,
        },
      ],
    }
    const handlers = makeRpcHandlers({
      store: fakeStore(), source: fakeSource(), log: () => {}, rateLimitStore,
    })
    const out = await handlers.read({ site: "intl" }, { signal: new AbortController().signal })
    expect(out.rateLimits).toEqual([
      { site: "intl", model: "deepseek-v4-pro", message: "rate limited", unlockAt: 123 },
    ])
    expect(Object.keys(out.rateLimits[0]).sort()).toEqual(["message", "model", "site", "unlockAt"])
  })

  it("returns an empty rateLimits array when no store is injected", async () => {
    const handlers = makeRpcHandlers({ store: fakeStore(), source: fakeSource(), log: () => {} })
    const out = await handlers.read({}, { signal: new AbortController().signal })
    expect(out.rateLimits).toEqual([])
  })

  it("passes the caller's abort signal through to the source", async () => {
    const controller = new AbortController()
    let seen: AbortSignal | undefined
    const handlers = makeRpcHandlers({
      store: fakeStore(), source: fakeSource({ signalSeen: (s) => { seen = s } }), log: () => {},
    })
    await handlers.read({}, { signal: controller.signal })
    expect(seen).toBe(controller.signal)
  })

  it("single-flights concurrent logins for the same site (M3 wiring)", async () => {
    let calls = 0
    let release: () => void = () => {}
    const handlers = makeRpcHandlers({
      store: fakeStore(), source: fakeSource(), log: () => {},
      performLogin: async () => { calls += 1; await new Promise<void>((r) => { release = r }); return validAuth("cn") },
    })
    const a = handlers.login({ site: "cn" })
    const b = handlers.login({ site: "cn" })
    release()
    const [ra, rb] = await Promise.all([a, b])
    expect(calls).toBe(1)
    expect(ra.ok && rb.ok).toBe(true)
  })

  it("archives the account after a successful login", async () => {
    let archived = false
    const handlers = makeRpcHandlers({
      store: fakeStore({ onArchive: () => { archived = true } }),
      source: fakeSource(), log: () => {},
      performLogin: async () => validAuth("intl"),
    })
    const out = await handlers.login({ site: "intl" })
    expect(out.ok).toBe(true)
    expect(archived).toBe(true)
  })

  it("returns an error result (never throws) when login fails", async () => {
    const handlers = makeRpcHandlers({
      store: fakeStore(), source: fakeSource(), log: () => {},
      performLogin: async () => { throw new Error("browser closed") },
    })
    const out = await handlers.login({ site: "intl" })
    expect(out.ok).toBe(false)
    expect(out.error).toContain("browser closed")
  })

  it("re-imports models after a successful login", async () => {
    let reimports = 0
    const handlers = makeRpcHandlers({
      store: fakeStore(), source: fakeSource(), log: () => {},
      performLogin: async () => validAuth("intl"),
      afterLogin: async () => { reimports += 1 },
    })
    const out = await handlers.login({ site: "intl" })
    expect(out.ok).toBe(true)
    expect(reimports).toBe(1)
  })

  it("does not block the login response on the post-login re-import", async () => {
    let release: () => void = () => {}
    const handlers = makeRpcHandlers({
      store: fakeStore(), source: fakeSource(), log: () => {},
      performLogin: async () => validAuth("intl"),
      afterLogin: () => new Promise<void>((r) => { release = r }),
    })
    const timed = await Promise.race([
      handlers.login({ site: "intl" }),
      new Promise<{ ok: boolean; error: string | null }>((r) =>
        setTimeout(() => r({ ok: false, error: "waited for re-import" }), 50)),
    ])
    expect(timed.ok).toBe(true)
    release() // let the pending re-import settle so no test leaks
  })

  it("does not re-import models when login fails", async () => {
    let reimports = 0
    const handlers = makeRpcHandlers({
      store: fakeStore(), source: fakeSource(), log: () => {},
      performLogin: async () => { throw new Error("browser closed") },
      afterLogin: async () => { reimports += 1 },
    })
    const out = await handlers.login({ site: "intl" })
    expect(out.ok).toBe(false)
    expect(reimports).toBe(0)
  })

  it("clears the site's failure cooldown after a successful login", async () => {
    let cleared: Site | null = null as Site | null
    const handlers = makeRpcHandlers({
      store: fakeStore(),
      source: fakeSource({ onClearFailure: (s) => { cleared = s } }),
      log: () => {},
      performLogin: async () => validAuth("intl"),
    })
    const out = await handlers.login({ site: "intl" })
    expect(out.ok).toBe(true)
    expect(cleared).toBe("intl")
  })

  it("does not clear the failure cooldown when login fails", async () => {
    let cleared = false
    const handlers = makeRpcHandlers({
      store: fakeStore(),
      source: fakeSource({ onClearFailure: () => { cleared = true } }),
      log: () => {},
      performLogin: async () => { throw new Error("browser closed") },
    })
    const out = await handlers.login({ site: "intl" })
    expect(out.ok).toBe(false)
    expect(cleared).toBe(false)
  })

  it("keeps login successful when the post-login re-import throws", async () => {
    const logs: string[] = []
    const handlers = makeRpcHandlers({
      store: fakeStore(), source: fakeSource(), log: (m) => logs.push(m),
      performLogin: async () => validAuth("intl"),
      afterLogin: async () => { throw new Error("catalog fetch failed") },
    })
    const out = await handlers.login({ site: "intl" })
    expect(out.ok).toBe(true)
    expect(out.error).toBeNull()
    // The re-import is fire-and-forget; its catch runs in a later microtask.
    await new Promise((r) => setTimeout(r, 0))
    expect(logs.some((m) => m.includes("post-login model re-import failed"))).toBe(true)
  })
})

describe("settings RPC handlers", () => {
  const baseDeps = () => ({
    store: fakeStore(), source: fakeSource(), log: () => {}, refreshMinutes: 10,
  })
  type Mapping = { provider: string; model: string }

  it("setConfig accepts a valid value and returns it", async () => {
    const got: { v?: number } = {}
    const handlers = makeRpcHandlers({
      ...baseDeps(),
      setRefreshMinutes: (v: number) => { got.v = v; return { ok: true } },
    })
    const out = await (handlers as unknown as { setConfig(i: unknown): Promise<unknown> }).setConfig(
      { refreshMinutes: 15 },
    )
    expect(got.v).toBe(15)
    expect(out).toEqual({ ok: true, refreshMinutes: 15, error: null })
  })

  it("setConfig rejects an out-of-range value without calling the setter", async () => {
    let called = false
    const handlers = makeRpcHandlers({
      ...baseDeps(),
      setRefreshMinutes: () => { called = true; return { ok: true } },
    })
    const out = (await (handlers as unknown as { setConfig(i: unknown): Promise<unknown> }).setConfig(
      { refreshMinutes: 99 },
    )) as { ok: boolean; refreshMinutes: number }
    expect(called).toBe(false)
    expect(out.ok).toBe(false)
    expect(out.refreshMinutes).toBe(10)
  })

  it("setConfig surfaces a write failure with the injected snapshot", async () => {
    const handlers = makeRpcHandlers({
      ...baseDeps(),
      setRefreshMinutes: () => ({ ok: false, error: "disk full" }),
    })
    const out = (await (handlers as unknown as { setConfig(i: unknown): Promise<unknown> }).setConfig(
      { refreshMinutes: 15 },
    )) as { ok: boolean; error: string | null; refreshMinutes: number }
    expect(out).toEqual({ ok: false, refreshMinutes: 10, error: "disk full" })
  })

  it("setModelMapping forwards codebuddyId/provider/model", async () => {
    const seen: { id?: string; m?: Mapping } = {}
    const handlers = makeRpcHandlers({
      ...baseDeps(),
      setModelMapping: (id: string, m: Mapping) => { seen.id = id; seen.m = m; return { ok: true } },
    })
    const out = await (handlers as unknown as { setModelMapping(i: unknown): Promise<unknown> }).setModelMapping(
      { codebuddyId: "brand-new", provider: "deepseek", model: "deepseek-v4" },
    )
    expect(seen).toEqual({ id: "brand-new", m: { provider: "deepseek", model: "deepseek-v4" } })
    expect(out).toEqual({ ok: true, error: null })
  })

  it("listUnmapped returns only unmapped models for the requested site", async () => {
    const catalog = [
      { id: "glm-5.3-flash", name: "GLM-5.3-Flash", credits: 0.08, imageInput: true, efforts: ["high"], defaultEffort: "high" },
      { id: "brand-new", name: "Brand New", credits: null, imageInput: true, efforts: ["high"], defaultEffort: "high" },
    ]
    const handlers = makeRpcHandlers({
      ...baseDeps(),
      getCatalog: () => catalog,
      loadConfig: () => DEFAULT_CONFIG,
    })
    const out = (await (handlers as unknown as { listUnmapped(i: unknown): Promise<unknown> }).listUnmapped(
      { site: "intl" },
    )) as { models: Array<{ id: string; name: string }> }
    expect(out.models).toEqual([{ id: "brand-new", name: "Brand New" }])
  })

  it("listUnmapped returns an empty list when no catalog is cached", async () => {
    const handlers = makeRpcHandlers({ ...baseDeps(), loadConfig: () => DEFAULT_CONFIG })
    const out = (await (handlers as unknown as { listUnmapped(i: unknown): Promise<unknown> }).listUnmapped(
      {},
    )) as { models: unknown[] }
    expect(out.models).toEqual([])
  })

  it("setModelMapping rejects an empty provider or model", async () => {
    let called = false
    const handlers = makeRpcHandlers({
      ...baseDeps(),
      setModelMapping: () => { called = true; return { ok: true } },
    })
    const out = (await (handlers as unknown as { setModelMapping(i: unknown): Promise<unknown> }).setModelMapping(
      { codebuddyId: "x", provider: "", model: "y" },
    )) as { ok: boolean; error: string | null }
    expect(called).toBe(false)
    expect(out.ok).toBe(false)
  })

  it("listUnmapped returns an empty list when loadConfig is not injected", async () => {
    const handlers = makeRpcHandlers({ ...baseDeps(), getCatalog: () => [] })
    const out = (await (handlers as unknown as { listUnmapped(i: unknown): Promise<unknown> }).listUnmapped(
      {},
    )) as { models: unknown[] }
    expect(out.models).toEqual([])
  })
  it("listModelsDev trims entries to {id, models:[{id,name}]} and handles null", async () => {
    const handlers = makeRpcHandlers({
      ...baseDeps(),
      readModelsDevCatalog: () => ({
        deepseek: { models: { "deepseek-v4": { name: "DeepSeek V4", cost: {} as never } } },
      }),
    })
    const out = (await (handlers as unknown as { listModelsDev(): Promise<unknown> }).listModelsDev()) as {
      providers: Array<{ id: string; models: Array<{ id: string; name: string }> }>
    }
    expect(out.providers).toEqual([
      { id: "deepseek", models: [{ id: "deepseek-v4", name: "DeepSeek V4" }] },
    ])

    const empty = makeRpcHandlers({ ...baseDeps(), readModelsDevCatalog: () => null })
    expect(await (empty as unknown as { listModelsDev(): Promise<unknown> }).listModelsDev()).toEqual({
      usedProviders: [], providers: [],
    })
  })

  it("listModelsDev reports the providers the user already maps to", async () => {
    const handlers = makeRpcHandlers({
      ...baseDeps(),
      readModelsDevCatalog: () => null,
      loadConfig: () => ({
        ...DEFAULT_CONFIG,
        models: { a: { provider: "some-vendor", model: "x" }, b: { provider: "deepseek", model: "y" } },
      }),
    })
    const out = (await (handlers as unknown as { listModelsDev(): Promise<unknown> }).listModelsDev()) as {
      usedProviders: string[]
    }
    expect(out.usedProviders).toEqual(["deepseek", "some-vendor"])
  })
})
