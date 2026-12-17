import { describe, expect, it } from "bun:test"
import { createQuotaStore, readQuota } from "./store"

const okBody = {
  ok: true,
  stale: false,
  remaining: 6245.56,
  used: 754.44,
  total: 7000,
  cycleStart: "2026-10-28 00:00:00",
  cycleEnd: "2026-11-27 23:59:59",
  resetAt: "2026-11-28 00:00:00",
  fetchedAt: "2026-11-05T00:00:00.000Z",
  error: null,
}

const client = (impl: (input?: { site?: "cn" | "intl" }) => Promise<unknown>, loginImpl?: (input: { site: "cn" | "intl" }) => Promise<unknown>) => ({
  read: impl,
  ...(loginImpl ? { login: loginImpl } : {}),
})

describe("readQuota", () => {
  it("maps a healthy answer to ok", async () => {
    const o = await readQuota({ getClient: () => client(async () => okBody) })
    expect(o.kind).toBe("ok")
    expect(o.quota.status).toBe("ok")
    expect(o.quota.remaining).toBe(6245.56)
  })

  it("maps stale:true to stale and keeps the numbers", async () => {
    const o = await readQuota({ getClient: () => client(async () => ({ ...okBody, stale: true, error: "upstream HTTP 500" })) })
    expect(o.kind).toBe("failed")
    expect(o.quota.status).toBe("stale")
    expect(o.quota.error).toBe("upstream HTTP 500")
  })

  it("maps ok:false to error", async () => {
    const o = await readQuota({ getClient: () => client(async () => ({ ok: false, stale: true, error: "no key" })) })
    expect(o.kind).toBe("failed")
    expect(o.quota.status).toBe("error")
    expect(o.quota.error).toBe("no key")
    expect(o.quota.remaining).toBeNull()
  })

  it("maps a rejected RPC call to failed instead of throwing", async () => {
    const o = await readQuota({
      getClient: () => client(async () => {
        throw new Error("RPC is unavailable: codebuddy-quota")
      }),
    })
    expect(o.kind).toBe("failed")
    expect(o.quota.status).toBe("error")
    expect(o.quota.error).toContain("RPC is unavailable")
  })

  it("keeps the previous numbers when the RPC rejects and a fallback exists", async () => {
    const good = (await readQuota({ getClient: () => client(async () => okBody) })).quota
    const o = await readQuota({
      getClient: () => client(async () => {
        throw new Error("boom")
      }),
      fallback: good,
    })
    expect(o.kind).toBe("failed")
    expect(o.quota.status).toBe("stale")
    expect(o.quota.remaining).toBe(6245.56)
  })

  it("keeps the asked site when a fallback from the other site is rejected by the server", async () => {
    const cn = (await readQuota({ getClient: () => client(async () => okBody) })).quota
    const o = await readQuota({
      getClient: () => client(async () => ({ ok: false, error: "no key" })),
      fallback: cn,
      site: "intl",
    })
    expect(o.kind).toBe("failed")
    expect(o.quota.site).toBe("intl")
    expect(o.quota.remaining).toBeNull()
  })
})

describe("createQuotaStore", () => {
  it("does not start twice", () => {
    const store = createQuotaStore(() => client(async () => okBody))
    const a = store.start()
    const b = store.start()
    b()
    expect(typeof a).toBe("function")
    a()
  })

  it("emits the reading to a subscriber", async () => {
    const store = createQuotaStore(() => client(async () => okBody))
    const seen: number[] = []
    const stop = store.subscribe((q) => {
      if (q.remaining !== null) seen.push(q.remaining)
    })
    await store.refresh({ force: true })
    stop()
    expect(seen).toEqual([6245.56])
  })

  it("resolves the client on every request, not once at construction", async () => {
    let generation = 0
    const store = createQuotaStore(() => {
      generation += 1
      const g = generation
      return client(async () => ({ ...okBody, remaining: g, used: 7000 - g }))
    })
    await store.refresh({ force: true })
    await store.refresh({ force: true })
    expect(generation).toBe(2)
  })

  it("passes the previous reading as a fallback, so a rejection keeps the numbers", async () => {
    let fail = false
    const store = createQuotaStore(() =>
      client(async () => {
        if (fail) throw new Error("boom")
        return okBody
      }),
    )
    await store.refresh({ force: true })
    fail = true
    await store.refresh({ force: true })
    expect(store.read().status).toBe("stale")
    expect(store.read().remaining).toBe(6245.56)
  })

  it("survives a client that cannot even be obtained", async () => {
    const store = createQuotaStore(() => {
      throw new Error("no server client")
    })
    await store.refresh({ force: true })
    expect(store.read().status).toBe("error")
    expect(store.read().error).toContain("no server client")
    expect(store.read().remaining).toBeNull()
  })

  it("passes the requested site into the RPC read", async () => {
    let seen: { site?: "cn" | "intl" } | undefined
    const store = createQuotaStore(() =>
      client(async (input) => {
        seen = input
        return { ...okBody, site: "intl" }
      }),
    )
    await store.refresh({ force: true, site: "intl" })
    expect(seen?.site).toBe("intl")
    expect(store.read().site).toBe("intl")
  })

  it("login calls RPC login and refreshes on success", async () => {
    let logged: "cn" | "intl" | null = null as "cn" | "intl" | null
    let reads = 0
    const store = createQuotaStore(() =>
      client(
        async () => { reads += 1; return okBody },
        async ({ site }) => { logged = site; return { ok: true, error: null } },
      ),
    )
    const ok = await store.login("intl")
    expect(ok).toBe(true)
    expect(logged).toBe("intl")
    expect(reads).toBe(1)
  })

  it("keeps the user's last choice when sites are switched rapidly", async () => {
    let release: () => void = () => {}
    const sites: Array<"cn" | "intl"> = []
    const store = createQuotaStore(() =>
      client(async (input) => {
        const s = input?.site ?? "cn"
        sites.push(s)
        if (s === "intl") await new Promise<void>((r) => { release = r })
        return { ...okBody, site: s }
      }),
    )
    // cn completes instantly; intl goes in-flight; user immediately clicks cn again.
    await store.refresh({ force: true, site: "cn" })
    const inFlight = store.refresh({ force: true, site: "intl" })
    const last = store.refresh({ force: true, site: "cn" })
    release()
    await Promise.all([inFlight, last])
    await new Promise((r) => setTimeout(r, 0))
    expect(store.read().site).toBe("cn") // last choice wins, not silently dropped
  })

  it("queues a different site requested during an in-flight refresh", async () => {
    let release: () => void = () => {}
    const sites: Array<"cn" | "intl"> = []
    const store = createQuotaStore(() =>
      client(async (input) => {
        const s = input?.site ?? "cn"
        sites.push(s)
        if (s === "cn") await new Promise<void>((r) => { release = r })
        return { ...okBody, site: s }
      }),
    )
    const first = store.refresh({ force: true, site: "cn" })
    // Second call with a different site lands while cn is still in flight.
    const second = store.refresh({ force: true, site: "intl" })
    release()
    await Promise.all([first, second])
    await new Promise((r) => setTimeout(r, 0))
    expect(sites).toContain("intl")
  })

  it("login returns false and does not refresh when the RPC fails", async () => {
    let reads = 0
    const store = createQuotaStore(() =>
      client(
        async () => { reads += 1; return okBody },
        async () => { throw new Error("browser cancelled") },
      ),
    )
    expect(await store.login("cn")).toBe(false)
    expect(reads).toBe(0)
  })

  it("does not let an older site's reply overwrite the latest site", async () => {
    const resolvers: Record<string, Array<() => void>> = { cn: [], intl: [] }
    const store = createQuotaStore(() =>
      client(async (input) => {
        const s = input?.site ?? "cn"
        await new Promise<void>((r) => { resolvers[s].push(r) })
        return { ...okBody, site: s, remaining: s === "intl" ? 222 : 111 }
      }),
    )
    const pIntl = store.refresh({ force: true, site: "intl" })
    const pCn = store.refresh({ force: true, site: "cn" })
    resolvers.cn[0]()
    await pCn
    expect(store.read().site).toBe("cn")
    resolvers.intl[0]()
    await pIntl
    expect(store.read().site).toBe("cn")
    expect(store.read().remaining).toBe(111)
  })
})

describe("quota store account + checkin actions", () => {
  const okWithClaim = {
    ...okBody,
    checkin: { site: "cn", active: true, checkedInToday: true, pending: false, credit: 150, fetchedAt: null, stale: false, error: null },
  }
  const actionClient = (claim: (input: { site: "cn" | "intl" }) => Promise<unknown>) => {
    let reads = 0
    const c = {
      read: async () => { reads += 1; return okWithClaim },
      checkinClaim: claim,
      switchAccount: async () => ({ ok: true, error: null }),
    }
    return { c, reads: () => reads }
  }

  it("claimCheckin forces a refresh on success", async () => {
    const { c, reads } = actionClient(async () => ({ ok: true, alreadyCheckedIn: false, credit: 150, error: null }))
    const store = createQuotaStore(() => c)
    const result = await store.claimCheckin("cn")
    expect(result.ok).toBe(true)
    expect(reads()).toBeGreaterThan(0)
  })

  it("checkinClaim does not refresh when the RPC fails", async () => {
    const { c, reads } = actionClient(async () => { throw new Error("boom") })
    const store = createQuotaStore(() => c)
    const result = await store.claimCheckin("cn")
    expect(result.ok).toBe(false)
    expect(reads()).toBe(0)
  })

  it("claimCheckin updates the reading with the refreshed quota", async () => {
    let reads = 0
    const c = {
      read: async () => {
        reads += 1
        return reads === 1
          ? { ...okBody, checkin: { site: "cn", active: true, checkedInToday: false, pending: true, credit: null, fetchedAt: null, stale: false, error: null } }
          : okWithClaim
      },
      checkinClaim: async () => ({ ok: true, alreadyCheckedIn: false, credit: 150, error: null }),
    }
    const store = createQuotaStore(() => c)
    await store.refresh({ force: true })
    expect(store.read().checkin?.pending).toBe(true)
    const result = await store.claimCheckin("cn")
    expect(result).toEqual({ ok: true, credit: 150, error: null })
    expect(reads).toBe(2)
    expect(store.read().checkin?.checkedInToday).toBe(true)
    expect(store.read().checkin?.pending).toBe(false)
  })

  it("switchAccount forwards to the RPC", async () => {
    let switched = ""
    const { c } = actionClient(async () => ({ ok: true, error: null }))
    ;(c as unknown as { switchAccount: (i: { site: string; id: string }) => Promise<unknown> }).switchAccount =
      async (i) => { switched = i.id; return { ok: true, error: null } }
    const store = createQuotaStore(() => c)
    expect((await store.switchAccount("cn", "cn:u2")).ok).toBe(true)
    expect(switched).toBe("cn:u2")
  })

  it("removeAccount forwards to the RPC and refreshes on success", async () => {
    let removed = ""
    let reads = 0
    const c = {
      read: async () => { reads += 1; return okWithClaim },
      removeAccount: async (i: { site: string; id: string }) => { removed = i.id; return { ok: true, error: null } },
    }
    const store = createQuotaStore(() => c)
    const result = await store.removeAccount("cn", "cn:u2")
    expect(result.ok).toBe(true)
    expect(removed).toBe("cn:u2")
    // A success rebuilds the account list via a forced read.
    expect(reads).toBeGreaterThan(0)
  })

  it("removeAccount does not refresh when the RPC fails", async () => {
    let reads = 0
    const c = {
      read: async () => { reads += 1; return okWithClaim },
      removeAccount: async () => ({ ok: false, error: "当前账号不可删除，请先切换到其他账号" }),
    }
    const store = createQuotaStore(() => c)
    const result = await store.removeAccount("cn", "cn:u2")
    expect(result.ok).toBe(false)
    expect(result.error).toContain("不可删除")
    expect(reads).toBe(0)
  })

  it("removeAccount reports when the client has no RPC", async () => {
    const store = createQuotaStore(() => ({ read: async () => okWithClaim }))
    const result = await store.removeAccount("cn", "cn:u2")
    expect(result.ok).toBe(false)
    expect(result.error).toBe("删除账号不可用")
  })

  it("switchAccount drops the old account's snapshot before refreshing", async () => {
    let reads = 0
    const old = { ...okBody, remaining: 111, checkin: { site: "cn", active: true, checkedInToday: true, pending: false, credit: 150, fetchedAt: null, stale: false, error: null } }
    const fresh = { ...okBody, remaining: 999, checkin: { site: "cn", active: true, checkedInToday: false, pending: true, credit: null, fetchedAt: null, stale: false, error: null } }
    let release: () => void = () => {}
    const store = createQuotaStore(() => ({
      read: async () => {
        reads += 1
        if (reads === 1) return old
        await new Promise<void>((r) => { release = r })
        return fresh
      },
      switchAccount: async () => ({ ok: true, error: null }),
    }))
    await store.refresh({ force: true, site: "cn" })
    expect(store.snapshots().cn?.remaining).toBe(111)
    const pending = store.switchAccount("cn", "cn:u2")
    await Promise.resolve()
    // While the post-switch refresh is in flight the old account's reading is gone.
    expect(store.snapshots().cn).toBeUndefined()
    release()
    await pending
    expect(store.snapshots().cn?.remaining).toBe(999)
  })

  it("switchAccount does not resurrect the old account's numbers when the refresh fails", async () => {
    let reads = 0
    const store = createQuotaStore(() => ({
      read: async () => {
        reads += 1
        if (reads === 1) return okBody // old account, healthy
        throw new Error("upstream down") // post-switch read fails
      },
      switchAccount: async () => ({ ok: true, error: null }),
    }))
    await store.refresh({ force: true, site: "cn" })
    expect(store.read().remaining).toBe(6245.56)
    await store.switchAccount("cn", "cn:u2")
    // The failed post-switch read must not restore the old account's numbers:
    // the reading may be an error state, but it carries no stale balance.
    expect(store.read().remaining).toBeNull()
    expect(store.snapshots().cn?.remaining ?? null).toBeNull()
  })

  it("keeps a snapshot per site and exposes the site being read", async () => {
    let releaseIntl: () => void = () => {}
    const store = createQuotaStore(() => ({
      read: async (input) => {
        const s = input.site ?? "cn"
        if (s === "intl") await new Promise<void>((r) => { releaseIntl = r })
        return { ...okBody, site: s, remaining: s === "intl" ? 222 : 111 }
      },
    }))
    await store.refresh({ force: true, site: "cn" })
    expect(store.snapshots().cn?.remaining).toBe(111)
    const pending = store.refresh({ force: true, site: "intl" })
    expect(store.pendingSite()).toBe("intl")
    releaseIntl()
    await pending
    expect(store.pendingSite()).toBeNull()
    expect(store.snapshots().intl?.remaining).toBe(222)
    expect(store.snapshots().cn?.remaining).toBe(111)
  })

  it("refreshing without a site targets the site chosen last", async () => {
    const calls: string[] = []
    const store = createQuotaStore(() => ({
      read: async (input) => {
        const s = input.site ?? "cn"
        calls.push(s)
        return { ...okBody, site: s }
      },
    }))
    await store.refresh({ force: true, site: "cn" })
    calls.length = 0
    await store.refresh({ maxAgeMs: 0 })
    expect(calls).toEqual(["cn"])
  })
})
