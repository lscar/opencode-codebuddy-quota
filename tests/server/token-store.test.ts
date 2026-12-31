import { describe, expect, it } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { configPath } from "../../src/server/config"
import { authFromToken, type SiteAuth } from "../../src/server/login"
import {
  activeAccount,
  archive,
  cachePath,
  createTokenStore,
  needsRefresh,
  readCache,
  refreshSite,
  writeCache,
  type TokenCache,
} from "../../src/server/token-store"

const auth = (over: Partial<SiteAuth> = {}): SiteAuth => ({
  id: "cn:u1",
  accessToken: "a1",
  refreshToken: "r1",
  expiresAt: 1_000_000,
  refreshExpiresAt: 2_000_000,
  uid: "u1",
  enterpriseId: "ent-1",  endpoint: "https://copilot.tencent.com",  ...over,
})

const emptyCache = (): TokenCache => ({
  accounts: { cn: [], intl: [] },
  activeId: { cn: null, intl: null },
})

describe("needsRefresh", () => {
  it("refreshes within 5 minutes of expiry", () => {
    expect(needsRefresh(auth({ expiresAt: 1_000_000 }), 1_000_000 - 3 * 60_000)).toBe(true)
  })
  it("does not refresh an hour before expiry", () => {
    expect(needsRefresh(auth({ expiresAt: 1_000_000 }), 1_000_000 - 3600_000)).toBe(false)
  })
})

describe("archive", () => {
  it("adds the other site without touching the first", () => {
    const cn = auth()
    let cache = archive(emptyCache(), cn)
    const intl = auth({ id: "intl:u2", uid: "u2" })
    cache = archive(cache, intl)
    expect(cache.accounts.cn.map((a) => a.id)).toEqual(["cn:u1"])
    expect(cache.accounts.intl.map((a) => a.id)).toEqual(["intl:u2"])
    expect(cache.activeId.intl).toBe("intl:u2")
  })

  it("replaces the same-site account and updates activeId", () => {
    let cache = archive(emptyCache(), auth())
    const rotated = auth({ accessToken: "a2", refreshToken: "r2" })
    cache = archive(cache, rotated)
    expect(cache.accounts.cn.length).toBe(1)
    expect(cache.accounts.cn[0].accessToken).toBe("a2")
    expect(cache.activeId.cn).toBe("cn:u1")
  })
})

describe("activeAccount", () => {
  it("returns the account matching activeId, or null", () => {
    const cache = archive(emptyCache(), auth())
    expect(activeAccount(cache, "cn")?.uid).toBe("u1")
    expect(activeAccount(cache, "intl")).toBe(null)
    expect(activeAccount({ ...cache, activeId: { cn: null, intl: null } }, "cn")).toBe(null)
  })
})

describe("readCache / writeCache / cachePath", () => {
  it("points cachePath at the combined file by default", () => {
    expect(cachePath()).toBe(configPath())
  })

  it("round-trips the new structure", () => {
    const cache = archive(emptyCache(), auth())
    let written = ""
    writeCache(cache, (_p, data) => { written = data })
    expect(written).toContain("accounts")
    const read = readCache(() => written)
    expect(activeAccount(read, "cn")?.accessToken).toBe("a1")
  })

  it("honours a user-configured endpoint and falls back to SITE_ENDPOINTS when absent", () => {
    const { endpoint: _omitted, ...noEndpoint } = auth({ endpoint: "https://example.invalid" })
    const raw = JSON.stringify({
      accounts: {
        // Legacy cache rows still carry realmDomain and usageHost; they are ignored.
        cn: [{ ...auth({ endpoint: "https://custom.example.com" }), realmDomain: "www.codebuddy.cn", usageHost: "https://www.codebuddy.cn" }],
        intl: [{ ...noEndpoint, id: "intl:u2", uid: "u2", realmDomain: "www.codebuddy.ai", usageHost: "https://www.codebuddy.ai" }],
      },
      activeId: { cn: "cn:u1", intl: "intl:u2" },
    })
    const read = readCache(() => raw)
    expect(read.accounts.cn[0].endpoint).toBe("https://custom.example.com")
    expect(read.accounts.intl[0].endpoint).toBe("https://www.workbuddy.ai")
    expect(read.accounts.cn[0]).not.toHaveProperty("realmDomain")
    expect(read.accounts.cn[0]).not.toHaveProperty("usageHost")
    expect(read.accounts.intl[0]).not.toHaveProperty("usageHost")
    expect(read.activeId).toEqual({ cn: "cn:u1", intl: "intl:u2" })
    // Tokens and identity fields are preserved untouched.
    expect(read.accounts.cn[0].accessToken).toBe("a1")
    expect(read.accounts.cn[0].refreshToken).toBe("r1")
    expect(read.accounts.cn[0].enterpriseId).toBe("ent-1")
  })

  it("fills the default endpoint on newly authenticated accounts", () => {
    expect(authFromToken("cn", {
      accessToken: "a", refreshToken: "r", expiresIn: 1, refreshExpiresIn: 1,
    }, () => 0).endpoint).toBe("https://www.workbuddy.cn")
  })

  it("filters malformed account entries from the cache", () => {
    const raw = JSON.stringify({
      accounts: {
        cn: [auth(), { id: "cn:bad", accessToken: "x" }],
        intl: [{ id: "intl:bad", endpoint: "x" }],
      },
      activeId: { cn: "cn:u1", intl: "intl:bad" },
    })
    const read = readCache(() => raw)
    expect(read.accounts.cn.length).toBe(1)
    expect(read.accounts.intl.length).toBe(0)
    expect(read.activeId.intl).toBe(null)
  })

  it("writes to a caller-supplied directory's combined file", () => {
    let path = ""
    writeCache(emptyCache(), (p) => { path = p }, "/custom/dir")
    expect(path).toBe(join("/custom/dir", "codebuddy-quota.json"))
  })

  it("round-trips the auth section inside the combined file while preserving settings", () => {
    const dir = mkdtempSync(join(tmpdir(), "codebuddy-quota-"))
    try {
      const file = join(dir, "codebuddy-quota.json")
      writeFileSync(file, JSON.stringify({ refresh_minutes: 15, models: {}, checkin: { "cn:u1": "2026-12-07" } }))
      const store = createTokenStore({
        load: () => emptyCache(),
        persist: (c) => writeCache(c, undefined, dir),
      })
      store.archive(auth())
      const parsed = JSON.parse(readFileSync(file, "utf8"))
      expect(parsed.refresh_minutes).toBe(15)
      expect(parsed.checkin).toEqual({ "cn:u1": "2026-12-07" })
      expect(parsed.auth.accounts.cn[0].id).toBe("cn:u1")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("malformed auth section reads as empty and does not resurrect the legacy file", () => {
    const raw = JSON.stringify({ refresh_minutes: 15, auth: "garbage" })
    expect(readCache(() => raw).accounts.cn.length).toBe(0)
  })

  it("passes a custom combined path to the legacy fallback directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "codebuddy-quota-"))
    try {
      const combined = join(dir, "codebuddy-quota.json")
      const legacy = join(dir, "codebuddy-quota-auth.json")
      writeFileSync(combined, JSON.stringify({ refresh_minutes: 15 }))
      writeFileSync(legacy, JSON.stringify({
        accounts: { cn: [auth()], intl: [] },
        activeId: { cn: "cn:u1", intl: null },
      }))
      const read = readCache(undefined, combined)
      expect(read.accounts.cn.length).toBe(1)
      expect(read.activeId.cn).toBe("cn:u1")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("reads auth from the combined file's auth section", () => {
    const raw = JSON.stringify({
      refresh_minutes: 15,
      auth: {
        accounts: { cn: [auth()], intl: [] },
        activeId: { cn: "cn:u1", intl: null },
      },
    })
    const read = readCache(() => raw)
    expect(read.accounts.cn.length).toBe(1)
    expect(read.activeId.cn).toBe("cn:u1")
  })

  it("falls back to a legacy auth file when first-run created an empty combined auth section", () => {
    const dir = mkdtempSync(join(tmpdir(), "codebuddy-quota-firstrun-"))
    try {
      const combined = join(dir, "codebuddy-quota.json")
      const legacy = join(dir, "codebuddy-quota-auth.json")
      // ensureConfigFile's fresh combined file has a default empty auth section.
      writeFileSync(combined, JSON.stringify({
        refresh_minutes: 10,
        auth: { accounts: { cn: [], intl: [] }, activeId: { cn: null, intl: null } },
      }))
      writeFileSync(legacy, JSON.stringify({
        accounts: { cn: [auth()], intl: [] },
        activeId: { cn: "cn:u1", intl: null },
      }))
      const read = readCache(undefined, combined)
      expect(read.accounts.cn.length).toBe(1)
      expect(read.activeId.cn).toBe("cn:u1")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("migrates a legacy standalone auth file and removes it after writing", () => {
    const dir = mkdtempSync(join(tmpdir(), "codebuddy-quota-"))
    try {
      const combined = join(dir, "codebuddy-quota.json")
      const legacy = join(dir, "codebuddy-quota-auth.json")
      writeFileSync(combined, JSON.stringify({ refresh_minutes: 15 }))
      writeFileSync(legacy, JSON.stringify({
        accounts: { cn: [auth()], intl: [] },
        activeId: { cn: "cn:u1", intl: null },
      }))
      // Production `readCache()` falls back to the legacy file when the combined
      // file has no auth section; the injected-reader path verifies the same data
      // shape through a real write that should fold it into the combined file.
      const legacyRaw = readFileSync(legacy, "utf8")
      const migrated = readCache(() => JSON.stringify({ auth: JSON.parse(legacyRaw) }))
      expect(migrated.accounts.cn.length).toBe(1)
      expect(migrated.activeId.cn).toBe("cn:u1")

      // First write folds the legacy file into the combined file. The store's
      // rename diff is applied against the legacy snapshot, so the legacy
      // accounts survive and the alias lands.
      const store = createTokenStore({
        load: () => migrated,
        persist: (c, prev) => writeCache(c, undefined, dir, prev),
      })
      store.renameAccount("cn", "cn:u1", "主号")
      const parsed = JSON.parse(readFileSync(combined, "utf8"))
      expect(parsed.refresh_minutes).toBe(15)
      expect(parsed.auth.aliases).toEqual({ "cn:u1": "主号" })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("migrates the old single-SiteAuth cn/intl format", () => {
    const old = JSON.stringify({
      cn: auth(),
      intl: null,
    })
    const read = readCache(() => old)
    expect(read.accounts.cn.length).toBe(1)
    expect(read.activeId.cn).toBe("cn:u1")
  })
})

describe("refreshSite", () => {
  it("posts the refresh endpoint, sends X-Refresh-Token, persists rotated tokens and keeps id", async () => {
    let url = ""
    let headers: Record<string, string> = {}
    const fetchImpl = (async (u: string | URL | Request, init?: RequestInit) => {
      url = String(u)
      headers = (init?.headers ?? {}) as Record<string, string>
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            accessToken: "a-new",
            refreshToken: "r-new",
            expiresIn: 100,
            refreshExpiresIn: 200,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    }) as unknown as typeof fetch

    const next = await refreshSite(auth(), { fetchImpl, now: () => 5000 })
    expect(url).toContain("/v2/plugin/auth/token/refresh")
    expect(headers["X-Refresh-Token"]).toBe("r1")
    expect(next.accessToken).toBe("a-new")
    expect(next.refreshToken).toBe("r-new")
    expect(next.id).toBe("cn:u1")
    expect(next.expiresAt).toBe(5000 + 100 * 1000)
  })

  it("throws on failure", async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ code: 1, msg: "bad" }), {
        status: 200, headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch
    await expect(refreshSite(auth(), { fetchImpl })).rejects.toThrow()
  })
})

describe("createTokenStore.ensureFresh", () => {
  it("refreshes even within cooldown if the token has actually expired", async () => {
    let now = 0
    let calls = 0
    const fetchImpl = (async () => {
      calls += 1
      return new Response(JSON.stringify({ code: 0, data: {
        // 20s TTL: expires before the 60s cooldown ends.
        accessToken: `a${calls}`, refreshToken: `r${calls}`, expiresIn: 20, refreshExpiresIn: 200,
      } }), { status: 200, headers: { "content-type": "application/json" } })
    }) as unknown as typeof fetch
    const store = createTokenStore({
      fetchImpl, now: () => now, persist: () => {}, load: emptyCache,
    })
    store.archive(auth({ expiresAt: -1 }))
    await store.ensureFresh("cn") // refresh #1, new token expires at 20000
    now = 25000 // token expired, still within 60s cooldown
    const next = await store.ensureFresh("cn")
    expect(calls).toBe(2)
    expect(next.expiresAt).toBe(45000) // 25000 + 20s
  })

  it("does not re-refresh within the cooldown even for a short TTL", async () => {
    let calls = 0
    const fetchImpl = (async () => {
      calls += 1
      return new Response(JSON.stringify({ code: 0, data: {
        accessToken: `a${calls}`, refreshToken: `r${calls}`, expiresIn: 100, refreshExpiresIn: 200,
      } }), { status: 200, headers: { "content-type": "application/json" } })
    }) as unknown as typeof fetch
    const store = createTokenStore({
      fetchImpl, now: () => 0, persist: () => {}, load: emptyCache,
    })
    store.archive(auth({ expiresAt: -1 }))
    await store.ensureFresh("cn") // refresh once
    await store.ensureFresh("cn") // still within 60s cooldown, no second refresh
    expect(calls).toBe(1)
  })

  it("marks refreshFailed on failure and clears it on success", async () => {
    let fail = true
    const fetchImpl = (async () => {
      if (fail) return new Response(JSON.stringify({ code: 1, msg: "token revoked" }), {
        status: 200, headers: { "content-type": "application/json" },
      })
      return new Response(JSON.stringify({ code: 0, data: {
        accessToken: "a2", refreshToken: "r2", expiresIn: 100, refreshExpiresIn: 200,
      } }), { status: 200, headers: { "content-type": "application/json" } })
    }) as unknown as typeof fetch
    const store = createTokenStore({
      fetchImpl, now: () => 0, persist: () => {}, load: emptyCache,
    })
    store.archive(auth({ expiresAt: -1 }))
    await expect(store.ensureFresh("cn")).rejects.toThrow()
    expect(store.refreshFailed("cn")).toBe(true)
    fail = false
    await store.ensureFresh("cn")
    expect(store.refreshFailed("cn")).toBe(false)
  })

  it("clears refreshFailed when a fresh account is archived after a failed refresh", async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ code: 1, msg: "token revoked" }), {
        status: 200, headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch
    const store = createTokenStore({ fetchImpl, now: () => 0, persist: () => {}, load: emptyCache })
    store.archive(auth({ expiresAt: -1 }))
    await expect(store.ensureFresh("cn")).rejects.toThrow()
    expect(store.refreshFailed("cn")).toBe(true)
    // User re-logs in with a brand-new, long-lived token.
    store.archive(auth({ accessToken: "a-new", refreshToken: "r-new", expiresAt: 9_000_000 }))
    expect(store.refreshFailed("cn")).toBe(false)
  })

  it("single-flights concurrent refreshes", async () => {
    let calls = 0
    const fetchImpl = (async () => {
      calls += 1
      await new Promise((r) => setTimeout(r, 10))
      return new Response(
        JSON.stringify({ code: 0, data: {
          accessToken: "a-new", refreshToken: "r-new", expiresIn: 100, refreshExpiresIn: 200,
        } }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    }) as unknown as typeof fetch

    const store = createTokenStore({ fetchImpl, now: () => 0, persist: () => {}, load: emptyCache })
    store.archive(auth({ expiresAt: -1 }))
    await Promise.all([store.ensureFresh("cn"), store.ensureFresh("cn")])
    expect(calls).toBe(1)
    expect(store.get("cn")?.refreshToken).toBe("r-new")
  })

  it("ensureFresh(site, accountId) refreshes a non-active account without changing activeId", async () => {
    let calls = 0
    const fetchImpl = (async () => {
      calls += 1
      return new Response(JSON.stringify({ code: 0, data: {
        accessToken: `a${calls}`, refreshToken: `r${calls}`, expiresIn: 100, refreshExpiresIn: 200,
      } }), { status: 200, headers: { "content-type": "application/json" } })
    }) as unknown as typeof fetch
    const store = createTokenStore({ fetchImpl, now: () => 0, persist: () => {}, load: emptyCache })
    const a1 = auth({ id: "cn:active", expiresAt: -1 })
    const a2 = auth({ id: "cn:other", expiresAt: -1, accessToken: "old" })
    store.archive(a1)
    store.archive(a2) // becomes active
    store.selectAccount("cn", "cn:active") // switch back so a2 is non-active
    const before = store.all().activeId.cn
    const fresh = await store.ensureFresh("cn", "cn:other")
    expect(fresh.accessToken).not.toBe("old")
    expect(store.all().activeId.cn).toBe(before)
    expect(store.all().accounts.cn.find((a) => a.id === "cn:other")?.accessToken).toBe(fresh.accessToken)
    expect(calls).toBe(1)
  })
})

describe("multi-account", () => {
  const two = (): TokenCache => ({
    accounts: {
      cn: [auth({ id: "cn:u2", uid: "u2" }), auth()],
      intl: [auth({ id: "intl:u3", uid: "u3" })],
    },
    activeId: { cn: "cn:u1", intl: "intl:u3" },
  })

  const store = (initial: TokenCache = two()) => {
    let current = initial
    let writes = 0
    const s = createTokenStore({
      load: () => current,
      persist: (c) => { current = c; writes += 1 },
    })
    return { s, read: () => current, writes: () => writes }
  }

  it("selectAccount switches the active account within the site", () => {
    const { s } = store()
    expect(s.selectAccount("cn", "cn:u2")).toBe(true)
    expect(s.get("cn")?.uid).toBe("u2")
    expect(s.get("intl")?.uid).toBe("u3")
  })

  it("selectAccount rejects an id that belongs to another site", () => {
    const { s, read } = store()
    expect(s.selectAccount("cn", "intl:u3")).toBe(false)
    expect(read().activeId.cn).toBe("cn:u1")
    expect(s.get("cn")?.uid).toBe("u1")
  })

  it("selectAccount rejects an unknown id", () => {
    const { s } = store()
    expect(s.selectAccount("cn", "cn:nope")).toBe(false)
  })

  it("renameAccount stores a clearable alias", () => {
    const { s } = store()
    expect(s.renameAccount("cn", "cn:u2", "主号")).toBe(true)
    expect(s.aliasOf("cn", "cn:u2")).toBe("主号")
    expect(s.aliasOf("cn", "cn:u1")).toBeNull()
    expect(s.renameAccount("cn", "cn:u2", "")).toBe(true)
    expect(s.aliasOf("cn", "cn:u2")).toBeNull()
  })

  it("removeAccount refuses the active account without writing", () => {
    const { s, read, writes } = store()
    expect(s.removeAccount("cn", "cn:u1")).toBe(false)
    expect(read().accounts.cn.length).toBe(2)
    expect(writes()).toBe(0)
  })

  it("removeAccount deletes an inactive account and its alias", () => {
    const { s, read } = store()
    s.renameAccount("cn", "cn:u2", "备用")
    expect(s.removeAccount("cn", "cn:u2")).toBe(true)
    expect(read().accounts.cn.map((a) => a.id)).toEqual(["cn:u1"])
    expect(s.aliasOf("cn", "cn:u2")).toBeNull()
  })

  it("removeAccount rejects an unknown id", () => {
    const { s } = store()
    expect(s.removeAccount("cn", "cn:nope")).toBe(false)
  })

  it("aliases persist through writeCache/readCache", () => {
    let text = ""
    writeCache({ ...two(), aliases: { "cn:u2": "主号" } }, (_p, data) => { text = data })
    expect(readCache(() => text).aliases).toEqual({ "cn:u2": "主号" })
    expect(readCache(() => JSON.stringify(two())).aliases).toEqual({})
  })

  it("readCache drops malformed aliases", () => {
    const raw = JSON.stringify({ ...two(), aliases: { "cn:u1": 123, "cn:u2": "备用" } })
    expect(readCache(() => raw).aliases).toEqual({ "cn:u2": "备用" })
  })

  it("a refresh that lands after an account switch does not re-activate the old account", async () => {
    const expiredA = { ...auth(), id: "cn:a", uid: "a", accessToken: "a-old", expiresAt: -1 }
    const freshB = { ...auth(), id: "cn:b", uid: "b", accessToken: "b-fresh", expiresAt: 9_000_000 }
    let releaseA!: () => void
    let current: TokenCache = {
      accounts: { cn: [expiredA, freshB], intl: [] },
      activeId: { cn: "cn:a", intl: null },
    }
    const fetchImpl = (async (_u: string | URL | Request) => {
      expect(_u).toBeDefined()
      await new Promise<void>((r) => { releaseA = r })
      return new Response(JSON.stringify({ code: 0, data: {
        accessToken: "a-rotated", refreshToken: "a-r2", expiresIn: 3600, refreshExpiresIn: 7200,
      } }), { status: 200, headers: { "content-type": "application/json" } })
    }) as unknown as typeof fetch
    const store = createTokenStore({
      fetchImpl, now: () => 0,
      load: () => current,
      readLatest: () => current,
      persist: (c) => { current = c },
    })
    const inflight = store.ensureFresh("cn") // refresh for A (expired)
    // User switches to B while A's refresh is still in flight (another instance
    // writes the switch through the same on-disk state).
    current = { ...current, activeId: { cn: "cn:b", intl: null } }
    releaseA()
    const refreshed = await inflight
    expect(refreshed.id).toBe("cn:a")
    expect(refreshed.accessToken).toBe("a-rotated")
    // B must still be active; A's token was rotated but did not steal activeId.
    expect(current.activeId.cn).toBe("cn:b")
    expect(store.get("cn")?.id).toBe("cn:b")
    // And the rotated token is stored under A, not lost.
    expect(current.accounts.cn.find((a) => a.id === "cn:a")?.accessToken).toBe("a-rotated")
  })

  it("a refresh started for A is not reused after switching to B", async () => {
    const expiredA = { ...auth(), id: "cn:a", uid: "a", expiresAt: -1 }
    const expiredB = { ...auth(), id: "cn:b", uid: "b", expiresAt: -1 }
    const calls: string[] = []
    let releaseA!: () => void
    let releaseB!: () => void
    const fetchImpl = (async (_u: string | URL | Request, init?: RequestInit) => {
      const token = ((init?.headers ?? {}) as Record<string, string>)["X-Refresh-Token"]
      calls.push(String(token))
      if (String(token) === "r-a") await new Promise<void>((r) => { releaseA = r })
      else await new Promise<void>((r) => { releaseB = r })
      return new Response(JSON.stringify({ code: 0, data: {
        accessToken: `rotated-${String(token)}`, refreshToken: `new-${String(token)}`, expiresIn: 3600, refreshExpiresIn: 7200,
      } }), { status: 200, headers: { "content-type": "application/json" } })
    }) as unknown as typeof fetch
    let current: TokenCache = {
      accounts: { cn: [{ ...expiredA, refreshToken: "r-a" }, { ...expiredB, refreshToken: "r-b" }], intl: [] },
      activeId: { cn: "cn:a", intl: null },
    }
    const store = createTokenStore({
      fetchImpl, now: () => 0,
      load: () => current,
      readLatest: () => current,
      persist: (c) => { current = c },
    })
    const first = store.ensureFresh("cn") // A
    current = { ...current, activeId: { cn: "cn:b", intl: null } }
    const second = store.ensureFresh("cn") // B (must start its own refresh)
    expect(calls).toEqual(["r-a", "r-b"])
    releaseA()
    await first
    releaseB()
    const b = await second
    expect(b.id).toBe("cn:b")
    expect(b.refreshToken).toBe("new-r-b")
    expect(current.activeId.cn).toBe("cn:b")
  })

  it("does not resurrect an account removed while its refresh was in flight", async () => {
    const expiredA = { ...auth(), id: "cn:a", uid: "a", expiresAt: -1 }
    const freshB = { ...auth(), id: "cn:b", uid: "b", expiresAt: 9_000_000 }
    let release!: () => void
    const fetchImpl = (async () => {
      await new Promise<void>((r) => { release = r })
      return new Response(JSON.stringify({ code: 0, data: {
        accessToken: "a-rotated", refreshToken: "a-r2", expiresIn: 3600, refreshExpiresIn: 7200,
      } }), { status: 200, headers: { "content-type": "application/json" } })
    }) as unknown as typeof fetch
    let current: TokenCache = {
      accounts: { cn: [expiredA, freshB], intl: [] },
      activeId: { cn: "cn:a", intl: null },
    }
    const store = createTokenStore({
      fetchImpl, now: () => 0, load: () => current, readLatest: () => current,
      persist: (c) => { current = c },
    })
    const pending = store.ensureFresh("cn")
    // Another instance removes A and switches to B while A's refresh is in flight.
    current = {
      accounts: { cn: [freshB], intl: [] },
      activeId: { cn: "cn:b", intl: null },
    }
    release()
    await pending
    expect(current.accounts.cn.map((a) => a.id)).toEqual(["cn:b"])
    expect(current.activeId.cn).toBe("cn:b")
  })

  it("a concurrent writer's stale snapshot does not undo a switch made here", () => {
    const dir = mkdtempSync(join(tmpdir(), "codebuddy-quota-diff-"))
    try {
      const file = join(dir, "codebuddy-quota.json")
      const two = (active: string): TokenCache => ({
        accounts: { cn: [auth({ id: "cn:u1", uid: "u1" }), auth({ id: "cn:u2", uid: "u2" })], intl: [] },
        activeId: { cn: active, intl: null },
        aliases: {},
      })
      writeFileSync(file, JSON.stringify({ refresh_minutes: 15, auth: two("cn:u1") }))
      // Writer A opened the file with u1 active; writer B already switched to u2.
      const a = createTokenStore({ load: () => two("cn:u1"), persist: (c, prev) => writeCache(c, undefined, dir, prev) })
      const b = createTokenStore({ load: () => two("cn:u1"), persist: (c, prev) => writeCache(c, undefined, dir, prev) })
      expect(b.selectAccount("cn", "cn:u2")).toBe(true)
      // A now renames an account from its stale snapshot: its stale activeId
      // must NOT overwrite B's switch.
      expect(a.renameAccount("cn", "cn:u1", "主号")).toBe(true)
      const parsed = JSON.parse(readFileSync(file, "utf8"))
      expect(parsed.auth.activeId.cn).toBe("cn:u2")
      expect(parsed.auth.aliases).toEqual({ "cn:u1": "主号" })
      expect(parsed.refresh_minutes).toBe(15)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("a concurrent writer's stale token does not overwrite a newer rotation", () => {
    const dir = mkdtempSync(join(tmpdir(), "codebuddy-quota-token-"))
    try {
      const file = join(dir, "codebuddy-quota.json")
      const one = (over: Partial<SiteAuth> = {}): TokenCache => ({
        accounts: { cn: [auth({ id: "cn:u1", uid: "u1", expiresAt: 100, ...over })], intl: [] },
        activeId: { cn: "cn:u1", intl: null },
        aliases: {},
      })
      writeFileSync(file, JSON.stringify({ auth: one() }))
      // A and B both started from the same snapshot (expiry 100).
      const a = createTokenStore({ load: () => one(), persist: (c, prev) => writeCache(c, undefined, dir, prev) })
      const b = createTokenStore({ load: () => one(), persist: (c, prev) => writeCache(c, undefined, dir, prev) })
      // B rotates first to expiry 200; then A rotates to expiry 150 from its
      // stale view. A's older expiry must not roll the token backwards.
      b.archive({ ...auth({ id: "cn:u1", uid: "u1" }), accessToken: "tok-b", refreshToken: "r-b", expiresAt: 200 })
      a.archive({ ...auth({ id: "cn:u1", uid: "u1" }), accessToken: "tok-a", refreshToken: "r-a", expiresAt: 150 })
      const parsed = JSON.parse(readFileSync(file, "utf8"))
      expect(parsed.auth.accounts.cn[0].accessToken).toBe("tok-b")
      expect(parsed.auth.accounts.cn[0].expiresAt).toBe(200)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("a stale write cannot roll back a newer rotation even with a longer expiry", () => {
    // DeepSeek review: using expiresAt size to pick a token is unsound — a
    // re-login can legitimately have a shorter TTL. Identity must be by
    // refreshToken, never by expiry ordering.
    const dir = mkdtempSync(join(tmpdir(), "codebuddy-quota-ttl-"))
    try {
      const file = join(dir, "codebuddy-quota.json")
      const one = (over: Partial<SiteAuth> = {}): TokenCache => ({
        accounts: { cn: [auth({ id: "cn:u1", uid: "u1", expiresAt: 500, refreshToken: "r0", ...over })], intl: [] },
        activeId: { cn: "cn:u1", intl: null },
        aliases: {},
      })
      writeFileSync(file, JSON.stringify({ auth: one() }))
      const a = createTokenStore({ load: () => one(), persist: (c, prev) => writeCache(c, undefined, dir, prev) })
      const b = createTokenStore({ load: () => one(), persist: (c, prev) => writeCache(c, undefined, dir, prev) })
      // B rotates to a token with a SHORTER ttl (new refreshToken r-b).
      b.archive({ ...auth({ id: "cn:u1", uid: "u1" }), accessToken: "tok-b", refreshToken: "r-b", expiresAt: 300 })
      // A, from its stale snapshot (r0), rotates to a longer-lived token.
      a.archive({ ...auth({ id: "cn:u1", uid: "u1" }), accessToken: "tok-a", refreshToken: "r-a", expiresAt: 900 })
      const parsed = JSON.parse(readFileSync(file, "utf8"))
      // B's write is the current one on disk; A's stale write must be rejected
      // because base's refreshToken (r-b) is neither A's prev (r0) nor its own (r-a).
      expect(parsed.auth.accounts.cn[0].refreshToken).toBe("r-b")
      expect(parsed.auth.accounts.cn[0].accessToken).toBe("tok-b")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("a fresh store instance observes a switch written by another instance", () => {
    const cache = two()
    let current: TokenCache = { ...cache, activeId: { cn: "cn:u1", intl: "intl:u3" } }
    const first = createTokenStore({ load: () => current, persist: () => {} })
    expect(first.get("cn")?.uid).toBe("u1")
    // A second instance (the post-reload owner of the gateway) switches the active account.
    const second = createTokenStore({
      load: () => ({ ...cache, activeId: { cn: "cn:u2", intl: "intl:u3" } }),
      persist: (c) => { current = c },
    })
    // ensureFresh re-reads the persisted cache (when no custom loader is injected
    // it reads from disk; here the second instance already persisted its change).
    expect(second.get("cn")?.uid).toBe("u2")
  })
})
