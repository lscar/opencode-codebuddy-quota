import { describe, expect, it } from "bun:test"
import { join } from "node:path"
import type { SiteAuth } from "./login"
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
} from "./token-store"

const auth = (over: Partial<SiteAuth> = {}): SiteAuth => ({
  id: "cn:u1",
  accessToken: "a1",
  refreshToken: "r1",
  expiresAt: 1_000_000,
  refreshExpiresAt: 2_000_000,
  uid: "u1",
  enterpriseId: "ent-1",
  realmDomain: "www.codebuddy.cn",
  endpoint: "https://copilot.tencent.com",
  usageHost: "https://www.codebuddy.cn",
  ...over,
})

const emptyCache = (): TokenCache => ({
  accounts: { cn: [], intl: [] },
  activeId: { cn: null, intl: null },
  selected: "cn",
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
  it("uses the v2 cache filename", () => {
    expect(cachePath("/base")).toBe(join("/base", "codebuddy-quota-auth.json"))
  })

  it("round-trips the new structure", () => {
    const cache = archive(emptyCache(), auth())
    let written = ""
    writeCache(cache, (_p, data) => { written = data })
    expect(written).toContain("accounts")
    const read = readCache(() => written)
    expect(activeAccount(read, "cn")?.accessToken).toBe("a1")
  })

  it("filters malformed account entries from the cache", () => {
    const raw = JSON.stringify({
      accounts: {
        cn: [auth(), { id: "cn:bad", accessToken: "x" }],
        intl: [{ id: "intl:bad", endpoint: "x" }],
      },
      activeId: { cn: "cn:u1", intl: "intl:bad" },
      selected: "cn",
    })
    const read = readCache(() => raw)
    expect(read.accounts.cn.length).toBe(1)
    expect(read.accounts.intl.length).toBe(0)
    expect(read.activeId.intl).toBe(null)
  })

  it("writes to a caller-supplied directory", () => {
    let path = ""
    writeCache(emptyCache(), (p) => { path = p }, "/custom/dir")
    expect(path).toBe(join("/custom/dir", "codebuddy-quota-auth.json"))
  })

  it("migrates the old single-SiteAuth cn/intl format", () => {
    const old = JSON.stringify({
      cn: auth(),
      intl: null,
      selected: "cn",
    })
    const read = readCache(() => old)
    expect(read.accounts.cn.length).toBe(1)
    expect(read.activeId.cn).toBe("cn:u1")
    expect(read.selected).toBe("cn")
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
})

describe("multi-account", () => {
  const two = (): TokenCache => ({
    accounts: {
      cn: [auth({ id: "cn:u2", uid: "u2" }), auth()],
      intl: [auth({ id: "intl:u3", uid: "u3" })],
    },
    activeId: { cn: "cn:u1", intl: "intl:u3" },
    selected: "cn",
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
})
