import { describe, expect, it } from "bun:test"
import { makeRpcHandlers } from "../src/server/rpc-handlers"
import { DEFAULT_CONFIG } from "../src/server/config"
import type { TokenStore, TokenCache } from "../src/server/token-store"
import type { QuotaSource, Reading } from "../src/server/quota-source"
import type { RateLimitStore } from "../src/server/rate-limit-store"
import type { CheckinSource } from "../src/server/checkin-source"
import type { Site } from "../src/shared"
import type { CatalogReadResult } from "../src/server/models-dev"

const reading = (): Reading => ({
  remaining: 100, used: 10, total: 110,
  cycleStart: null, cycleEnd: null, resetAt: null,
  fetchedAt: "2026-11-20T00:00:00.000Z", stale: false, error: null, cached: false, ageSeconds: 0,
})

const emptyCache = (): TokenCache => ({
  accounts: { cn: [], intl: [] },
  activeId: { cn: null, intl: null },
})

import type { SiteAuth } from "../src/server/login"

const validAuth = (site: Site): SiteAuth => ({
  id: `${site}:u1`, accessToken: "a", refreshToken: "r",
  expiresAt: Date.now() + 3_600_000, refreshExpiresAt: Date.now() + 86_400_000,
  uid: "u1", enterpriseId: null, realmDomain: site === "cn" ? "www.codebuddy.cn" : "www.codebuddy.ai",
  endpoint: site === "cn" ? "https://copilot.tencent.com" : "https://www.codebuddy.ai",
  usageHost: site === "cn" ? "https://www.codebuddy.cn" : "https://www.codebuddy.ai",
})

type FakeStore = TokenStore & {
  _cache: () => TokenCache
  _setFailed: (s: Site, v: boolean) => void
}

function fakeStore(opts: {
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
    all: () => cache,
    refreshFailed: (s) => failed[s],
    archive: opts.onArchive ?? (() => {}),
    get: () => null,
    activeAccount: () => null,
    ensureFresh: async () => { throw new Error("unused") },
    selectAccount: () => false,
    renameAccount: () => false,
    removeAccount: () => false,
    aliasOf: () => null,
    reload: () => {},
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
  it("config reads current values from disk, not a boot-time scalar", async () => {
    const handlers = makeRpcHandlers({
      store: fakeStore(), source: fakeSource(), log: () => {},
      // Boot scalars deliberately disagree with the disk values below.
      refreshMinutes: 7, overwriteConfig: true,
      loadConfig: () => ({ ...DEFAULT_CONFIG, refresh_minutes: 20, overwrite_config: false }),
    })
    expect(await handlers.config()).toEqual({
      refreshMinutes: 20, overwrite_config: false, auto_activities: true, contextK: 500, outputK: 64,
    })
  })

  it("config returns model limits from disk and falls back when loadConfig is absent", async () => {
    const handlers = makeRpcHandlers({
      store: fakeStore(), source: fakeSource(), log: () => {},
      loadConfig: () => ({ ...DEFAULT_CONFIG, model_context_k: 300, model_output_k: 32 }),
    })
    expect(await handlers.config()).toEqual({
      refreshMinutes: 10, overwrite_config: false, auto_activities: true, contextK: 300, outputK: 32,
    })
    const fallback = makeRpcHandlers({
      store: fakeStore(), source: fakeSource(), log: () => {}, refreshMinutes: 7, overwriteConfig: true,
    })
    expect(await fallback.config()).toEqual({
      refreshMinutes: 7, overwrite_config: true, auto_activities: true, contextK: 500, outputK: 64,
    })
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

  it("exposes rate limits for the current account, projected to the wire shape", async () => {
    const rateLimitStore: RateLimitStore = {
      record: () => {}, clear: () => {},
      // `fakeStore()` has no active account, so rpc-handlers passes "" as the id.
      list: (site, accountId) => [
        {
          site, accountId, model: "deepseek-v4-pro", message: "rate limited", unlockAt: 123,
          retryAfter: "120", at: 1,
        },
      ],
    }
    const handlers = makeRpcHandlers({
      store: fakeStore(), source: fakeSource(), log: () => {}, rateLimitStore,
    })
    const out = await handlers.read({ site: "intl" }, { signal: new AbortController().signal })
    expect(out.rateLimits).toEqual([
      { site: "intl", accountId: "", model: "deepseek-v4-pro", message: "rate limited", unlockAt: 123 },
    ])
    expect(Object.keys(out.rateLimits[0]).sort()).toEqual(["accountId", "message", "model", "site", "unlockAt"])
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
    let checkinResets = 0
    let accountChanges = 0
    const handlers = makeRpcHandlers({
      store: fakeStore({ onArchive: () => { archived = true } }),
      source: fakeSource(), log: () => {},
      performLogin: async () => validAuth("intl"),
      checkin: { read: async () => { throw new Error("never") }, claim: async () => ({ ok: false as const, unavailable: true as const }), reset: () => { checkinResets += 1 } },
      onAccountChange: () => { accountChanges += 1 },
    })
    const out = await handlers.login({ site: "intl" })
    expect(out.ok).toBe(true)
    expect(archived).toBe(true)
    // A re-login/add can change which account check-in status and catalogs belong to.
    expect(checkinResets).toBe(1)
    expect(accountChanges).toBe(1)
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

  it("setConfig writes both fields atomically and returns them", async () => {
    const got: { r?: number; o?: boolean } = {}
    const handlers = makeRpcHandlers({
      ...baseDeps(),
      loadConfig: () => DEFAULT_CONFIG,
      setSettings: (r: number, o: boolean) => { got.r = r; got.o = o; return { ok: true } },
    })
    const out = await (handlers as unknown as { setConfig(i: unknown): Promise<unknown> }).setConfig(
      { refreshMinutes: 15, overwrite_config: true },
    )
    expect(got).toEqual({ r: 15, o: true })
    expect(out).toEqual({ ok: true, refreshMinutes: 15, overwrite_config: true, auto_activities: true, contextK: 500, outputK: 64, error: null })
  })

  it("setConfig keeps the disk overwrite value when the key is omitted", async () => {
    const got: { o?: boolean } = {}
    const handlers = makeRpcHandlers({
      ...baseDeps(),
      // Boot scalar says true, but disk says false — disk must win.
      overwriteConfig: true,
      loadConfig: () => ({ ...DEFAULT_CONFIG, overwrite_config: false }),
      setSettings: (_r: number, o: boolean) => { got.o = o; return { ok: true } },
    })
    const out = await (handlers as unknown as { setConfig(i: unknown): Promise<unknown> }).setConfig(
      { refreshMinutes: 15 },
    )
    expect(got.o).toBe(false)
    expect(out).toEqual({ ok: true, refreshMinutes: 15, overwrite_config: false, auto_activities: true, contextK: 500, outputK: 64, error: null })
  })

  it("setConfig rejects a non-boolean overwrite_config without writing", async () => {
    let called = false
    const handlers = makeRpcHandlers({
      ...baseDeps(),
      loadConfig: () => DEFAULT_CONFIG,
      setSettings: () => { called = true; return { ok: true } },
    })
    const out = await (handlers as unknown as { setConfig(i: unknown): Promise<unknown> }).setConfig(
      { refreshMinutes: 15, overwrite_config: "yes" },
    )
    expect(called).toBe(false)
    expect(out).toEqual({ ok: false, refreshMinutes: 10, overwrite_config: false, auto_activities: true, contextK: 500, outputK: 64, error: "overwrite_config must be a boolean" })
  })

  it("setConfig rejects an out-of-range value without calling the writer", async () => {
    let called = false
    const handlers = makeRpcHandlers({
      ...baseDeps(),
      loadConfig: () => ({ ...DEFAULT_CONFIG, refresh_minutes: 20 }),
      setSettings: () => { called = true; return { ok: true } },
    })
    const out = await (handlers as unknown as { setConfig(i: unknown): Promise<unknown> }).setConfig(
      { refreshMinutes: 99 },
    )
    expect(called).toBe(false)
    expect(out).toEqual({ ok: false, refreshMinutes: 20, overwrite_config: false, auto_activities: true, contextK: 500, outputK: 64, error: "refresh_minutes must be an integer from 1 to 30" })
  })

  it("setConfig returns current disk values on write failure, not boot scalars", async () => {
    const handlers = makeRpcHandlers({
      ...baseDeps(),
      // Deliberately stale boot scalars; disk values must be returned.
      refreshMinutes: 7, overwriteConfig: true,
      loadConfig: () => ({ ...DEFAULT_CONFIG, refresh_minutes: 20, overwrite_config: true }),
      setSettings: () => ({ ok: false, error: "disk full" }),
    })
    const out = await (handlers as unknown as { setConfig(i: unknown): Promise<unknown> }).setConfig(
      { refreshMinutes: 15, overwrite_config: false },
    )
    expect(out).toEqual({ ok: false, refreshMinutes: 20, overwrite_config: true, auto_activities: true, contextK: 500, outputK: 64, error: "disk full" })
  })

  it("setConfig with an empty object does not write the config", async () => {
    let called = false
    const handlers = makeRpcHandlers({
      ...baseDeps(),
      loadConfig: () => ({ ...DEFAULT_CONFIG, refresh_minutes: 20, overwrite_config: true }),
      setSettings: () => { called = true; return { ok: true } },
    })
    const out = await (handlers as unknown as { setConfig(i: unknown): Promise<unknown> }).setConfig({})
    expect(called).toBe(false)
    expect(out).toEqual({ ok: true, refreshMinutes: 20, overwrite_config: true, auto_activities: true, contextK: 500, outputK: 64, error: null })
  })

  it("setConfig preserves the untouched field's disk value (partial updates)", async () => {
    // Regression for the concurrent-write Major: switching overwrite alone must
    // carry the disk interval forward, not a caller's stale UI value.
    const writes: Array<{ r: number; o: boolean }> = []
    let disk = { ...DEFAULT_CONFIG, refresh_minutes: 20, overwrite_config: false }
    const handlers = makeRpcHandlers({
      ...baseDeps(),
      loadConfig: () => disk,
      setSettings: (r: number, o: boolean) => {
        writes.push({ r, o })
        disk = { ...disk, refresh_minutes: r, overwrite_config: o }
        return { ok: true }
      },
    })
    const call = (i: unknown) => (handlers as unknown as { setConfig(i: unknown): Promise<unknown> }).setConfig(i)
    await call({ overwrite_config: true })
    expect(writes).toEqual([{ r: 20, o: true }])
    await call({ refreshMinutes: 25 })
    expect(writes).toEqual([{ r: 20, o: true }, { r: 25, o: true }])
  })

  it("setConfig survives a success-then-failure sequence without drifting from disk", async () => {
    // Regression for the Major: after a successful ON write, a failed OFF write
    // must report the real disk state (ON), not the boot-time OFF scalar.
    let disk = { ...DEFAULT_CONFIG, refresh_minutes: 10, overwrite_config: false }
    const handlers = makeRpcHandlers({
      ...baseDeps(),
      refreshMinutes: 10, overwriteConfig: false,
      loadConfig: () => disk,
      setSettings: (r: number, o: boolean) => {
        if (o === false) return { ok: false, error: "disk full" }
        disk = { ...disk, refresh_minutes: r, overwrite_config: o }
        return { ok: true }
      },
    })
    const call = (i: unknown) => (handlers as unknown as { setConfig(i: unknown): Promise<unknown> }).setConfig(i)
    expect(await call({ refreshMinutes: 10, overwrite_config: true })).toEqual({ ok: true, refreshMinutes: 10, overwrite_config: true, auto_activities: true, contextK: 500, outputK: 64, error: null })
    // Disk is now overwrite=true; the failed OFF write must report true back.
    expect(await call({ refreshMinutes: 10, overwrite_config: false })).toEqual({ ok: false, refreshMinutes: 10, overwrite_config: true, auto_activities: true, contextK: 500, outputK: 64, error: "disk full" })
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

  it("setModelExcluded forwards codebuddyId/excluded", async () => {
    const got: { id?: string; ex?: boolean } = {}
    const handlers = makeRpcHandlers({
      ...baseDeps(),
      setModelExcluded: (id: string, ex: boolean) => { got.id = id; got.ex = ex; return { ok: true } },
    })
    const out = await (handlers as unknown as { setModelExcluded(i: unknown): Promise<unknown> }).setModelExcluded(
      { codebuddyId: "gpt-5.4", excluded: true },
    )
    expect(got).toEqual({ id: "gpt-5.4", ex: true })
    expect(out).toEqual({ ok: true, error: null })
  })

  it("setModelExcluded rejects an empty id", async () => {
    const handlers = makeRpcHandlers({ ...baseDeps(), setModelExcluded: () => { throw new Error("should not be called") } })
    const out = await (handlers as unknown as { setModelExcluded(i: unknown): Promise<unknown> }).setModelExcluded(
      { codebuddyId: "", excluded: true },
    )
    expect(out).toEqual({ ok: false, error: expect.any(String) })
  })

  it("listModels merges both sites by id and annotates mapped/excluded", async () => {
    const cn = [
      { id: "gpt-5.4", name: "GPT", credits: null, imageInput: true, efforts: ["high"], defaultEffort: "high" },
      { id: "glm-5.3", name: "GLM", credits: null, imageInput: true, efforts: ["high"], defaultEffort: "high" },
    ]
    const intl = [
      { id: "gpt-5.4", name: "GPT intl", credits: null, imageInput: true, efforts: ["high"], defaultEffort: "high" },
    ]
    const handlers = makeRpcHandlers({
      ...baseDeps(),
      getCatalog: (site: "cn" | "intl") => (site === "cn" ? cn : intl),
      loadConfig: () => ({
        ...DEFAULT_CONFIG,
        models: { "gpt-5.4": { provider: "openai", model: "gpt-5.4" } },
        excluded_models: ["glm-5.3"],
      }),
    })
    const out = (await (handlers as unknown as { listModels(): Promise<unknown> }).listModels()) as {
      models: Array<{
        id: string
        name: string
        mapped: boolean
        excluded: boolean
        provider: string | null
        providerName: string | null
      }>
    }
    expect(out.models).toHaveLength(2)
    // Sorted by id ascending so the settings list and the config file agree.
    expect(out.models).toEqual([
      { id: "glm-5.3", name: "GLM", mapped: false, excluded: true, provider: null, providerName: null },
      { id: "gpt-5.4", name: "GPT", mapped: true, excluded: false, provider: "openai", providerName: null },
    ])
  })

  it("listModels annotates each model with its mapped provider and vendor display name", async () => {
    const handlers = makeRpcHandlers({
      ...baseDeps(),
      getCatalog: () => [
        { id: "x", name: "X", credits: null, imageInput: false, efforts: [], defaultEffort: null },
        { id: "y", name: "Y", credits: null, imageInput: false, efforts: [], defaultEffort: null },
      ],
      loadConfig: () => ({
        ...DEFAULT_CONFIG,
        models: { x: { provider: "deepseek", model: "m" } },
      }),
      readModelsDevCatalog: () => ({ deepseek: { name: "DeepSeek", models: {} } }),
    })
    const out = (await (handlers as unknown as { listModels(): Promise<unknown> }).listModels()) as {
      models: Array<{ id: string; provider: string | null; providerName: string | null }>
    }
    expect(out.models.find((m) => m.id === "x")).toMatchObject({
      provider: "deepseek",
      providerName: "DeepSeek",
    })
    expect(out.models.find((m) => m.id === "y")).toMatchObject({
      provider: null,
      providerName: null,
    })
  })

  it("listModels sorts models by id, not by catalog order", async () => {
    const cn = [
      { id: "zeta", name: "Zeta", credits: null, imageInput: true, efforts: ["high"], defaultEffort: "high" },
      { id: "alpha", name: "Alpha", credits: null, imageInput: true, efforts: ["high"], defaultEffort: "high" },
      { id: "Mike", name: "Mike", credits: null, imageInput: true, efforts: ["high"], defaultEffort: "high" },
    ]
    const handlers = makeRpcHandlers({
      ...baseDeps(),
      getCatalog: () => cn,
      loadConfig: () => DEFAULT_CONFIG,
    })
    const out = (await (handlers as unknown as { listModels(): Promise<unknown> }).listModels()) as {
      models: Array<{ id: string }>
    }
    expect(out.models.map((m) => m.id)).toEqual(["Mike", "alpha", "zeta"])
  })

  it("listModels returns an empty list when no catalog is cached", async () => {
    const handlers = makeRpcHandlers({ ...baseDeps() })
    const out = (await (handlers as unknown as { listModels(): Promise<unknown> }).listModels()) as {
      models: unknown[]
    }
    expect(out.models).toEqual([])
  })
  it("listModelsDev reports catalog status, version and trimmed providers", async () => {
    const result: CatalogReadResult = {
      catalog: {
        deepseek: { name: "DeepSeek", models: { "deepseek-v4": { name: "DeepSeek V4" } } },
      },
      status: "ok",
      catalogVersion: "v10（2.6.6）",
    }
    const handlers = makeRpcHandlers({ ...baseDeps(), readCatalogStatus: () => result })
    const out = (await (handlers as unknown as { listModelsDev(): Promise<unknown> }).listModelsDev()) as {
      catalogStatus: string
      supportedCatalogVersion: string
      catalogVersion: string | null
      providers: Array<{ id: string; name: string; models: Array<{ id: string; name: string }> }>
      usedProviders?: unknown
    }
    expect(out).toEqual({
      catalogStatus: "ok",
      supportedCatalogVersion: "v10",
      catalogVersion: "v10（2.6.6）",
      providers: [{ id: "deepseek", name: "DeepSeek", models: [{ id: "deepseek-v4", name: "DeepSeek V4" }] }],
    })
    expect(out).not.toHaveProperty("usedProviders")
  })

  it("listModelsDev passes through a version-mismatch status with no providers", async () => {
    const result: CatalogReadResult = {
      catalog: null,
      status: "version-mismatch",
      catalogVersion: "v4（2.6.6）",
    }
    const handlers = makeRpcHandlers({ ...baseDeps(), readCatalogStatus: () => result })
    const out = (await (handlers as unknown as { listModelsDev(): Promise<unknown> }).listModelsDev()) as {
      catalogStatus: string
      catalogVersion: string | null
      providers: unknown[]
    }
    expect(out.catalogStatus).toBe("version-mismatch")
    expect(out.catalogVersion).toBe("v4（2.6.6）")
    expect(out.providers).toEqual([])
  })
})

describe("check-in and account RPC handlers", () => {
  const baseDeps = () => ({
    store: fakeStore({ withAccount: "cn" }), source: fakeSource(), log: () => {}, refreshMinutes: 10,
  })
  const checkinSource = (over: Partial<CheckinSource> = {}): CheckinSource => ({
    read: async () => ({
      site: "cn" as const, active: true, checkedInToday: false, credit: null,
      fetchedAt: "2026-12-07T00:00:00.000Z", stale: false, error: null,
    }),
    claim: async () => ({ ok: true as const, alreadyCheckedIn: false, credit: 150 }),
    reset: () => {},
    ...over,
  })

  const record = () => ({ isChecked: (_id: string, _date: string) => false })

  it("read carries the check-in state out", async () => {
    const handlers = makeRpcHandlers({ ...baseDeps(), checkin: checkinSource(), checkinRecord: record })
    const out = await handlers.read({ site: "cn" }, { signal: new AbortController().signal })
    expect(out.checkin).toMatchObject({ active: true, pending: true })
  })

  it("read survives a check-in source that throws", async () => {
    const handlers = makeRpcHandlers({
      ...baseDeps(),
      checkin: checkinSource({ read: async () => { throw new Error("boom") } }),
    })
    const out = await handlers.read({ site: "cn" }, { signal: new AbortController().signal })
    expect(out.remaining).toBe(100)
    expect(out.checkin).toBeNull()
  })

  it("checkinClaim returns the credited amount", async () => {
    const handlers = makeRpcHandlers({ ...baseDeps(), checkin: checkinSource() })
    const out = await (handlers as unknown as {
      checkinClaim(i: unknown): Promise<unknown>
    }).checkinClaim({ site: "cn" })
    expect(out).toEqual({ ok: true, alreadyCheckedIn: false, credit: 150, error: null })
  })

  it("checkinClaim clears the site's quota cache after a successful claim", async () => {
    let cleared: Site[] = []
    const handlers = makeRpcHandlers({
      ...baseDeps(),
      source: fakeSource({ onClearFailure: (s) => { cleared.push(s) } }),
      checkin: checkinSource(),
    })
    const out = await (handlers as unknown as {
      checkinClaim(i: unknown): Promise<{ ok: boolean }>
    }).checkinClaim({ site: "cn" })
    expect(out.ok).toBe(true)
    expect(cleared).toEqual(["cn"])
  })

  it("checkinClaim does not clear the quota cache when the claim is unavailable", async () => {
    let cleared = false
    const handlers = makeRpcHandlers({
      ...baseDeps(),
      source: fakeSource({ onClearFailure: () => { cleared = true } }),
      checkin: checkinSource({ claim: async () => ({ ok: false as const, unavailable: true }) }),
    })
    await (handlers as unknown as {
      checkinClaim(i: unknown): Promise<unknown>
    }).checkinClaim({ site: "cn" })
    expect(cleared).toBe(false)
  })

  it("checkinClaim maps an unavailable activity to a clean answer", async () => {
    const handlers = makeRpcHandlers({
      ...baseDeps(),
      checkin: checkinSource({ claim: async () => ({ ok: false as const, unavailable: true }) }),
    })
    const out = await (handlers as unknown as {
      checkinClaim(i: unknown): Promise<unknown>
    }).checkinClaim({ site: "cn" })
    expect(out).toEqual({ ok: false, alreadyCheckedIn: false, credit: 0, error: null })
  })

  it("switchAccount keeps account-scoped caches and re-imports the catalog", async () => {
    let selected = ""
    let cleared = 0
    let reset = 0
    let changed = 0
    const store = fakeStore({ withAccount: "cn" })
    ;(store as unknown as { selectAccount: (s: Site, id: string) => boolean }).selectAccount =
      (s, id) => { selected = `${s}:${id}`; return true }
    const handlers = makeRpcHandlers({
      store, source: fakeSource({ onClearFailure: () => { cleared += 1 } }), log: () => {},
      checkin: checkinSource({ reset: () => { reset += 1 } }),
      onAccountChange: () => { changed += 1 },
    })
    const out = await (handlers as unknown as {
      switchAccount(i: unknown): Promise<{ ok: boolean }>
    }).switchAccount({ site: "cn", id: "cn:u2" })
    expect(out.ok).toBe(true)
    expect(selected).toBe("cn:cn:u2")
    expect(cleared).toBe(0)
    expect(reset).toBe(0)
    expect(changed).toBe(1)
  })

  it("switchAccount re-imports the switched account's model catalog", async () => {
    const imported: { site: string | null } = { site: null }
    const store = fakeStore({ withAccount: "cn" })
    ;(store as unknown as { selectAccount: (s: Site, id: string) => boolean }).selectAccount =
      () => true
    const handlers = makeRpcHandlers({
      store, source: fakeSource(), log: () => {},
      afterLogin: async (s) => { imported.site = s },
    })
    await (handlers as unknown as {
      switchAccount(i: unknown): Promise<{ ok: boolean }>
    }).switchAccount({ site: "cn", id: "cn:u2" })
    // The import is fire-and-forget; let the microtask settle.
    await Promise.resolve()
    expect(imported.site).toBe("cn")
  })

  it("listAccounts reloads the persisted cache before reporting the active account", async () => {
    let reloaded = 0
    const store = fakeStore({ withAccount: "cn" })
    ;(store as unknown as { reload: () => void }).reload = () => { reloaded += 1 }
    const handlers = makeRpcHandlers({ ...baseDeps(), store })
    await handlers.listAccounts()
    expect(reloaded).toBe(1)
  })

  it("removeAccount refuses the active account with a readable error", async () => {
    const handlers = makeRpcHandlers({ ...baseDeps() })
    const out = await (handlers as unknown as {
      removeAccount(i: unknown): Promise<{ ok: boolean; error: string | null }>
    }).removeAccount({ site: "cn", id: "cn:u1" })
    expect(out).toEqual({ ok: false, error: "active account cannot be removed" })
  })

  it("setConfig only changes auto_activities and keeps the other fields from disk", async () => {
    let got: { r?: number; o?: boolean; a?: boolean } = {}
    const handlers = makeRpcHandlers({
      ...baseDeps(),
      loadConfig: () => ({ ...DEFAULT_CONFIG, refresh_minutes: 20, overwrite_config: true }),
      setSettings: (r, o, a) => { got = { r, o, a }; return { ok: true } },
    })
    await (handlers as unknown as {
      setConfig(i: unknown): Promise<unknown>
    }).setConfig({ auto_activities: false })
    expect(got).toEqual({ r: 20, o: true, a: false })
  })

  it("setConfig rejects a non-boolean auto_activities without writing", async () => {
    let called = false
    const handlers = makeRpcHandlers({
      ...baseDeps(),
      loadConfig: () => DEFAULT_CONFIG,
      setSettings: () => { called = true; return { ok: true } },
    })
    const out = await (handlers as unknown as { setConfig(i: unknown): Promise<unknown> }).setConfig(
      { auto_activities: "yes" },
    )
    expect(called).toBe(false)
    expect(out).toEqual({ ok: false, refreshMinutes: 10, overwrite_config: false, auto_activities: true, contextK: 500, outputK: 64, error: "auto_activities must be a boolean" })
  })

  it("setConfig forwards contextK/outputK to the writer and returns them", async () => {
    const got: { r?: number; o?: boolean; a?: boolean; c?: number; out?: number } = {}
    const handlers = makeRpcHandlers({
      ...baseDeps(),
      loadConfig: () => DEFAULT_CONFIG,
      setSettings: (r, o, a, c, outK) => {
        got.r = r; got.o = o; got.a = a; got.c = c; got.out = outK
        return { ok: true }
      },
    })
    const out = await (handlers as unknown as { setConfig(i: unknown): Promise<unknown> }).setConfig(
      { contextK: 300, outputK: 32 },
    )
    expect(got).toEqual({ r: 10, o: false, a: true, c: 300, out: 32 })
    expect(out).toEqual({
      ok: true, refreshMinutes: 10, overwrite_config: false, auto_activities: true,
      contextK: 300, outputK: 32, error: null,
    })
  })

  it("setConfig rejects invalid model limits without writing", async () => {
    const invalid = [
      { contextK: 0 },
      { outputK: 20001 },
      { contextK: 1.5 },
      { contextK: 100, outputK: 200 },
      { contextK: "" },
      { contextK: 20001 },
      { outputK: 0 },
      { contextK: 10, outputK: 11 },
    ]
    for (const input of invalid) {
      let called = false
      const handlers = makeRpcHandlers({
        ...baseDeps(),
        loadConfig: () => ({ ...DEFAULT_CONFIG, model_context_k: 300, model_output_k: 32 }),
        setSettings: () => { called = true; return { ok: true } },
      })
      const out = await (handlers as unknown as { setConfig(i: unknown): Promise<unknown> }).setConfig(input)
      expect(called).toBe(false)
      expect(out).toEqual({
        ok: false, refreshMinutes: 10, overwrite_config: false, auto_activities: true,
        contextK: 300, outputK: 32,
        error: "model limits must be integers from 1 to 20000 and output <= context",
      })
    }
  })

  it("setConfig preserves disk model limits on an unrelated update or partial limit update", async () => {
    const writes: Array<{ r: number; o: boolean; a: boolean; c?: number; out?: number }> = []
    let disk = { ...DEFAULT_CONFIG, model_context_k: 300, model_output_k: 32 }
    const handlers = makeRpcHandlers({
      ...baseDeps(),
      loadConfig: () => disk,
      setSettings: (r, o, a, c, outK) => {
        writes.push({ r, o, a, c, out: outK })
        disk = {
          ...disk,
          refresh_minutes: r, overwrite_config: o, auto_activities: a,
          ...(c !== undefined || outK !== undefined
            ? { model_context_k: c ?? disk.model_context_k, model_output_k: outK ?? disk.model_output_k }
            : {}),
        }
        return { ok: true }
      },
    })
    const call = (i: unknown) => (handlers as unknown as { setConfig(i: unknown): Promise<unknown> }).setConfig(i)
    expect(await call({ refreshMinutes: 15 })).toEqual({
      ok: true, refreshMinutes: 15, overwrite_config: false, auto_activities: true,
      contextK: 300, outputK: 32, error: null,
    })
    expect(writes).toEqual([{ r: 15, o: false, a: true }])
    expect(await call({ contextK: 400 })).toEqual({
      ok: true, refreshMinutes: 15, overwrite_config: false, auto_activities: true,
      contextK: 400, outputK: 32, error: null,
    })
    expect(writes[1]).toEqual({ r: 15, o: false, a: true, c: 400, out: 32 })
  })

  it("setConfig rejects an outputK-only update that exceeds the disk contextK", async () => {
    let called = false
    const handlers = makeRpcHandlers({
      ...baseDeps(),
      loadConfig: () => ({ ...DEFAULT_CONFIG, model_context_k: 300, model_output_k: 32 }),
      setSettings: () => { called = true; return { ok: true } },
    })
    const out = await (handlers as unknown as { setConfig(i: unknown): Promise<unknown> }).setConfig({ outputK: 400 })
    expect(called).toBe(false)
    expect(out).toEqual({
      ok: false, refreshMinutes: 10, overwrite_config: false, auto_activities: true,
      contextK: 300, outputK: 32,
      error: "model limits must be integers from 1 to 20000 and output <= context",
    })
  })

  it("setConfig re-imports models once after a successful limits write", async () => {
    let reimports = 0
    const handlers = makeRpcHandlers({
      ...baseDeps(),
      loadConfig: () => DEFAULT_CONFIG,
      setSettings: () => ({ ok: true }),
      afterSettingsChange: async () => { reimports += 1 },
    })
    const out = await (handlers as unknown as { setConfig(i: unknown): Promise<unknown> }).setConfig(
      { contextK: 300, outputK: 32 },
    )
    expect(out).toMatchObject({ ok: true })
    expect(reimports).toBe(1)
  })

  it("setConfig does not re-import when limits are not supplied or the write fails", async () => {
    // No limits supplied: only the interval changes, so no model re-import.
    let reimports = 0
    const handlers = makeRpcHandlers({
      ...baseDeps(),
      loadConfig: () => DEFAULT_CONFIG,
      setSettings: () => ({ ok: true }),
      afterSettingsChange: async () => { reimports += 1 },
    })
    const call = (i: unknown) => (handlers as unknown as { setConfig(i: unknown): Promise<unknown> }).setConfig(i)
    await call({ refreshMinutes: 15 })
    expect(reimports).toBe(0)
    // Invalid limits: no write happens, so no re-import either.
    await call({ contextK: 0 })
    expect(reimports).toBe(0)
    await call({})
    expect(reimports).toBe(0)
    // A failed write must not fire the hook.
    const failing = makeRpcHandlers({
      ...baseDeps(),
      loadConfig: () => DEFAULT_CONFIG,
      setSettings: () => ({ ok: false, error: "disk full" }),
      afterSettingsChange: async () => { reimports += 1 },
    })
    await (failing as unknown as { setConfig(i: unknown): Promise<unknown> }).setConfig({ contextK: 300 })
    expect(reimports).toBe(0)
  })

  it("setConfig survives a rejecting afterSettingsChange and still returns ok", async () => {
    const logs: string[] = []
    const handlers = makeRpcHandlers({
      store: fakeStore(), source: fakeSource(), log: (m) => logs.push(m),
      loadConfig: () => DEFAULT_CONFIG,
      setSettings: () => ({ ok: true }),
      afterSettingsChange: async () => { throw new Error("registry unreachable") },
    })
    const out = await (handlers as unknown as { setConfig(i: unknown): Promise<unknown> }).setConfig(
      { contextK: 300, outputK: 32 },
    )
    expect(out).toMatchObject({ ok: true, contextK: 300 })
    // The re-import is fire-and-forget; its catch runs in a later microtask.
    await new Promise((r) => setTimeout(r, 0))
    expect(logs.some((m) => m.includes("post-settings model re-import failed"))).toBe(true)
  })

  it("does not block the setConfig response on the post-settings re-import", async () => {
    // A hung import (never-resolving promise) must still let the save answer.
    let release: () => void = () => {}
    const handlers = makeRpcHandlers({
      ...baseDeps(),
      loadConfig: () => DEFAULT_CONFIG,
      setSettings: () => ({ ok: true }),
      afterSettingsChange: () => new Promise<void>((r) => { release = r }),
    })
    const call = (handlers as unknown as { setConfig(i: unknown): Promise<{ ok: boolean; contextK: number }> }).setConfig
    const timed = await Promise.race([
      call({ contextK: 300, outputK: 32 }),
      new Promise<{ ok: boolean }>((r) => setTimeout(() => r({ ok: false }), 50)),
    ])
    expect(timed.ok).toBe(true)
    release() // let the pending re-import settle so no test leaks
  })
})
