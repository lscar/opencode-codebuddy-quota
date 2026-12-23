// Tests for the GUI quota store: view site/account state, startup site
// priority, account pass-through on RPC calls and the travel actions.
import { describe, expect, it } from "bun:test"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
const storeModule = require("../../gui/store.js")
const { createQuotaStore, bootstrapSite } = storeModule

type Call = { method: string; input: Record<string, unknown> }

const SITES_CN_DEFAULT = [
  { site: "cn", available: true, accounts: [{ id: "cn:A", label: "alice" }], activeId: "cn:A" },
  { site: "intl", available: false, accounts: [], activeId: null },
]

const SITES_INTL_ONLY = [
  { site: "cn", available: false, accounts: [], activeId: null },
  { site: "intl", available: true, accounts: [{ id: "intl:X", label: "xavier" }], activeId: "intl:X" },
]

const SITES_CN_TWO = [
  { site: "cn", available: true, accounts: [{ id: "cn:A", label: "alice" }, { id: "cn:B", label: "bob" }], activeId: "cn:A" },
  { site: "intl", available: false, accounts: [], activeId: null },
]

function quotaPayload(site: string, remaining: number, sites: unknown[], extra: Record<string, unknown> = {}) {
  return {
    ok: true,
    stale: false,
    cached: false,
    ageSeconds: 0,
    remaining,
    used: 1000 - remaining,
    total: 1000,
    cycleStart: "2026-01-01 00:00:00",
    cycleEnd: "2026-01-03 00:00:00",
    resetAt: "2026-01-03 00:00:00",
    fetchedAt: "2026-01-01 12:00:00",
    error: null,
    site,
    sites,
    checkin: null,
    travel: null,
    rateLimits: [],
    ...extra,
  }
}

function travelPayload(site: string, state: string, extra: Record<string, unknown> = {}) {
  return {
    site,
    active: true,
    state,
    canDepart: state === "idle",
    canClaim: state === "arrived",
    rewardCredit: 50,
    arriveAt: null,
    fetchedAt: null,
    stale: false,
    error: null,
    ...extra,
  }
}

function makeRpc(handler: (call: Call) => unknown) {
  const calls: Call[] = []
  const rpc = async (method: string, input?: Record<string, unknown>) => {
    const call = { method, input: input || {} }
    calls.push(call)
    return handler(call)
  }
  return { rpc, calls }
}

describe("bootstrapSite", () => {
  it("picks cn when cn has a default account", () => {
    expect(bootstrapSite(SITES_CN_DEFAULT)).toBe("cn")
  })

  it("picks intl when only intl has a default account", () => {
    expect(bootstrapSite(SITES_INTL_ONLY)).toBe("intl")
  })

  it("returns null when neither site has a default account", () => {
    const sites = [
      { site: "cn", available: false, accounts: [], activeId: null },
      { site: "intl", available: false, accounts: [], activeId: null },
    ]
    expect(bootstrapSite(sites)).toBeNull()
  })

  it("ignores an activeId that is not in the site's account list", () => {
    const sites = [
      { site: "cn", available: true, accounts: [{ id: "cn:A", label: "alice" }], activeId: "cn:GHOST" },
      { site: "intl", available: false, accounts: [], activeId: null },
    ]
    expect(bootstrapSite(sites)).toBeNull()
  })

  it("is exposed on the store module exports", () => {
    expect(typeof storeModule.bootstrapSite).toBe("function")
  })
})

describe("store startup site priority", () => {
  it("boots intl when listAccounts says only intl has a default account and the cn read fails", async () => {
    const { rpc, calls } = makeRpc(({ method, input }) => {
      if (method === "listAccounts") return { sites: SITES_INTL_ONLY }
      if (method === "read") {
        if (input.site === "cn") throw new Error("no account on cn")
        return quotaPayload("intl", 321, SITES_INTL_ONLY)
      }
      throw new Error(`unexpected rpc ${method}`)
    })
    const store = createQuotaStore({ rpc })
    const list = await rpc("listAccounts", {})
    const boot = bootstrapSite(list.sites)
    expect(boot).toBe("intl")
    await store.setViewSite(boot)
    expect(store.viewSite()).toBe("intl")
    expect(store.read().site).toBe("intl")
    expect(store.read().remaining).toBe(321)
    const reads = calls.filter((c) => c.method === "read")
    expect(reads).toEqual([{ method: "read", input: { site: "intl" } }])
  })

  it("falls back to the cn shell when neither site has a default account", async () => {
    const empty = [
      { site: "cn", available: false, accounts: [], activeId: null },
      { site: "intl", available: false, accounts: [], activeId: null },
    ]
    const { rpc, calls } = makeRpc(({ method, input }) => {
      if (method === "listAccounts") return { sites: empty }
      if (method === "read") throw new Error("not logged in")
      throw new Error(`unexpected rpc ${method}`)
    })
    const store = createQuotaStore({ rpc })
    const list = await rpc("listAccounts", {})
    const boot = bootstrapSite(list.sites)
    expect(boot).toBeNull()
    await store.refresh({ site: "cn" })
    expect(store.viewSite()).toBe("cn")
    expect(store.read().remaining).toBeNull()
    expect(calls.filter((c) => c.method === "read")).toEqual([{ method: "read", input: { site: "cn" } }])
  })
})

describe("store view site and display account", () => {
  it("setViewSite('intl') reads intl and never shows the cn snapshot under intl", async () => {
    const { rpc, calls } = makeRpc(({ method, input }) => {
      if (method === "read") {
        if (input.site === "intl") return quotaPayload("intl", 500, SITES_CN_DEFAULT)
        return quotaPayload("cn", 100, SITES_CN_DEFAULT)
      }
      throw new Error(`unexpected rpc ${method}`)
    })
    const store = createQuotaStore({ rpc })
    await store.refresh({ site: "cn" })
    expect(store.read().remaining).toBe(100)
    await store.setViewSite("intl")
    expect(store.viewSite()).toBe("intl")
    expect(store.read().site).toBe("intl")
    expect(store.read().remaining).toBe(500)
    expect(calls.filter((c) => c.method === "read")).toEqual([
      { method: "read", input: { site: "cn" } },
      { method: "read", input: { site: "intl" } },
    ])
    // The previous site is no longer cached: switching back does a fresh read,
    // so the stale cn snapshot cannot be served as if it were current.

    const failing = makeRpc(({ method, input }) => {
      if (method !== "read") throw new Error(`unexpected rpc ${method}`)
      if (input.site === "intl") throw new Error("intl down")
      return quotaPayload("cn", 100, SITES_CN_DEFAULT)
    })
    const store2 = createQuotaStore({ rpc: failing.rpc })
    await store2.refresh({ site: "cn" })
    expect(store2.read().remaining).toBe(100)
    await store2.setViewSite("intl")
    expect(store2.read().site).toBe("intl")
    expect(store2.read().remaining).toBeNull()
    expect(store2.read().status).toBe("error")
  })

  it("setViewSite validates the site and rejects unknown values", async () => {
    const { rpc, calls } = makeRpc(() => quotaPayload("cn", 100, SITES_CN_DEFAULT))
    const store = createQuotaStore({ rpc })
    await expect(store.setViewSite("mars")).rejects.toThrow()
    expect(store.viewSite()).toBe("cn")
    expect(calls).toEqual([])
  })

  it("setViewSite clears the site snapshot so a failed read cannot resurrect old numbers", async () => {
    let fail = false
    const { rpc } = makeRpc(({ method, input }) => {
      if (method !== "read") throw new Error(`unexpected rpc ${method}`)
      if (fail) throw new Error("boom")
      return quotaPayload(input.site === "intl" ? "intl" : "cn", 100, SITES_CN_DEFAULT)
    })
    const store = createQuotaStore({ rpc })
    await store.refresh({ site: "cn" })
    expect(store.read().remaining).toBe(100)
    fail = true
    await store.setViewSite("cn")
    expect(store.read().remaining).toBeNull()
    expect(store.read().status).toBe("error")
  })

  it("setViewAccount('cn','cn:B') sends accountId and clears A's snapshot before the read", async () => {
    const { rpc, calls } = makeRpc(({ method, input }) => {
      if (method !== "read") throw new Error(`unexpected rpc ${method}`)
      if (input.accountId === "cn:B") return quotaPayload("cn", 777, SITES_CN_TWO)
      return quotaPayload("cn", 111, SITES_CN_TWO)
    })
    const store = createQuotaStore({ rpc })
    await store.refresh({ site: "cn" })
    expect(store.read().remaining).toBe(111)
    await store.setViewAccount("cn", "cn:B")
    expect(store.displayAccount("cn")).toBe("cn:B")
    expect(store.read().remaining).toBe(777)
    expect(calls.filter((c) => c.method === "read")).toEqual([
      { method: "read", input: { site: "cn" } },
      { method: "read", input: { site: "cn", accountId: "cn:B" } },
    ])
  })

  it("a failed read for B never keeps A's numbers on screen", async () => {
    const { rpc } = makeRpc(({ method, input }) => {
      if (method !== "read") throw new Error(`unexpected rpc ${method}`)
      if (input.accountId === "cn:B") throw new Error("B failed")
      return quotaPayload("cn", 111, SITES_CN_TWO)
    })
    const store = createQuotaStore({ rpc })
    await store.refresh({ site: "cn" })
    expect(store.read().remaining).toBe(111)
    await store.setViewAccount("cn", "cn:B")
    expect(store.displayAccount("cn")).toBe("cn:B")
    expect(store.read().remaining).toBeNull()
    expect(store.read().status).toBe("error")
    expect(store.snapshots().cn.remaining).toBeNull()
  })

  it("displayAccount falls back to the site's activeId when no viewId is set", async () => {
    const { rpc } = makeRpc(({ method }) => {
      if (method !== "read") throw new Error(`unexpected rpc ${method}`)
      return quotaPayload("cn", 111, SITES_CN_TWO)
    })
    const store = createQuotaStore({ rpc })
    await store.refresh({ site: "cn" })
    expect(store.displayAccount("cn")).toBe("cn:A")
    expect(store.displayAccount("intl")).toBeNull()
    await store.setViewAccount("cn", "cn:B")
    expect(store.displayAccount("cn")).toBe("cn:B")
    // viewId is per site: intl keeps its own (empty) choice.
    expect(store.displayAccount("intl")).toBeNull()
  })

  it("viewId is independent per site across a site switch", async () => {
    const sites = [
      { site: "cn", available: true, accounts: [{ id: "cn:A", label: "alice" }, { id: "cn:B", label: "bob" }], activeId: "cn:A" },
      { site: "intl", available: true, accounts: [{ id: "intl:X", label: "x" }, { id: "intl:Y", label: "y" }], activeId: "intl:X" },
    ]
    const { rpc } = makeRpc(({ method, input }) => {
      if (method !== "read") throw new Error(`unexpected rpc ${method}`)
      return quotaPayload(String(input.site), input.accountId === "cn:B" ? 222 : 100, sites)
    })
    const store = createQuotaStore({ rpc })
    await store.refresh({ site: "cn" })
    await store.setViewAccount("cn", "cn:B")
    expect(store.displayAccount("cn")).toBe("cn:B")
    await store.setViewSite("intl")
    expect(store.displayAccount("intl")).toBe("intl:X")
    expect(store.displayAccount("cn")).toBe("cn:B")
  })

  it("refresh() with no options reads the current viewSite", async () => {
    const { rpc, calls } = makeRpc(({ method, input }) => {
      if (method !== "read") throw new Error(`unexpected rpc ${method}`)
      return quotaPayload(String(input.site), 100, SITES_INTL_ONLY)
    })
    const store = createQuotaStore({ rpc })
    await store.setViewSite("intl")
    calls.length = 0
    await store.refresh()
    expect(calls).toEqual([{ method: "read", input: { site: "intl" } }])
  })

  it("bare refresh() re-reads the viewed account, not the default account", async () => {
    const { rpc, calls } = makeRpc(({ method, input }) => {
      if (method !== "read") throw new Error(`unexpected rpc ${method}`)
      return quotaPayload("cn", input.accountId === "cn:B" ? 777 : 111, SITES_CN_TWO)
    })
    const store = createQuotaStore({ rpc })
    await store.refresh({ site: "cn" })
    await store.setViewAccount("cn", "cn:B")
    calls.length = 0
    const body = store.refresh()
    // The pending read already targets B, not just the final settled state.
    expect(calls[calls.length - 1]).toEqual({ method: "read", input: { site: "cn", accountId: "cn:B" } })
    await body
    expect(store.displayAccount("cn")).toBe("cn:B")
    expect(store.read().remaining).toBe(777)
  })

  it("displayAccount falls back to activeId when the viewed account disappears", async () => {
    let sites = SITES_CN_TWO
    const { rpc } = makeRpc(({ method }) => {
      if (method !== "read") throw new Error(`unexpected rpc ${method}`)
      return quotaPayload("cn", 111, sites)
    })
    const store = createQuotaStore({ rpc })
    await store.refresh({ site: "cn" })
    await store.setViewAccount("cn", "cn:B")
    expect(store.displayAccount("cn")).toBe("cn:B")
    // B is gone from the account list (removed elsewhere); viewId must not
    // keep labelling the screen as B.
    sites = SITES_CN_DEFAULT
    await store.refresh({ site: "cn" })
    expect(store.displayAccount("cn")).toBe("cn:A")
  })

  it("removeAccount on the viewed account resets displayAccount to activeId", async () => {
    let sites: unknown[] = SITES_CN_TWO
    const { rpc, calls } = makeRpc(({ method, input }) => {
      if (method === "removeAccount") {
        sites = SITES_CN_DEFAULT
        return { ok: true, error: null }
      }
      if (method !== "read") throw new Error(`unexpected rpc ${method}`)
      return quotaPayload("cn", input.accountId === "cn:B" ? 777 : 111, sites)
    })
    const store = createQuotaStore({ rpc })
    await store.refresh({ site: "cn" })
    await store.setViewAccount("cn", "cn:B")
    expect(store.displayAccount("cn")).toBe("cn:B")
    const r = await store.removeAccount("cn", "cn:B")
    expect(r.ok).toBe(true)
    expect(store.displayAccount("cn")).toBe("cn:A")
    const reads = calls.filter((c) => c.method === "read")
    expect(reads[reads.length - 1]).toEqual({ method: "read", input: { site: "cn" } })
  })

  it("keeps the newest request's snapshot when an older read settles late", async () => {
    const resolvers: Array<(value: unknown) => void> = []
    const rpc = (method: string, input?: Record<string, unknown>) => {
      if (method !== "read") throw new Error(`unexpected rpc ${method}`)
      return new Promise((resolve) => {
        resolvers.push(() => resolve(quotaPayload(String(input?.site), input?.accountId === "cn:B" ? 777 : 111, SITES_CN_TWO)))
      })
    }
    const store = createQuotaStore({ rpc })
    const first = store.refresh({ site: "cn" })
    const second = store.setViewAccount("cn", "cn:B")
    // Resolve B first, then the stale A read.
    resolvers[1](undefined)
    await second
    resolvers[0](undefined)
    await first
    expect(store.read().remaining).toBe(777)
    expect(store.displayAccount("cn")).toBe("cn:B")
  })

  it("different account snapshots do not overlap", async () => {
    const sites = [
      { site: "cn", available: true, accounts: [{ id: "cn:A", label: "alice" }, { id: "cn:B", label: "bob" }], activeId: "cn:A" },
      { site: "intl", available: false, accounts: [], activeId: null },
    ]
    const { rpc } = makeRpc(({ method, input }) => {
      if (method !== "read") throw new Error(`unexpected rpc ${method}`)
      const remaining = input.accountId === "cn:B" ? 200 : 100
      return quotaPayload("cn", remaining, sites, {
        checkin: { site: "cn", active: true, checkedInToday: input.accountId === "cn:B", pending: false, credit: null, fetchedAt: null, stale: false, error: null },
        travel: travelPayload("cn", input.accountId === "cn:B" ? "arrived" : "idle"),
      })
    })
    const store = createQuotaStore({ rpc })
    await store.refresh({ site: "cn" })
    expect(store.read().remaining).toBe(100)
    expect(store.read().checkin!.checkedInToday).toBe(false)
    expect(store.read().travel!.state).toBe("idle")
    await store.setViewAccount("cn", "cn:B")
    expect(store.read().remaining).toBe(200)
    expect(store.read().checkin!.checkedInToday).toBe(true)
    expect(store.read().travel!.state).toBe("arrived")
    // Switching back to the default account reads A again, not B's cached data.
    await store.setViewAccount("cn", "cn:A")
    expect(store.read().remaining).toBe(100)
    expect(store.read().travel!.state).toBe("idle")
  })
})

describe("store claim and travel actions", () => {
  it("claimCheckin passes accountId through and refreshes the same account", async () => {
    const { rpc, calls } = makeRpc(({ method, input }) => {
      if (method === "checkinClaim") return { ok: true, alreadyCheckedIn: false, credit: 5, error: null }
      if (method === "read") return quotaPayload(String(input.site), 100, SITES_CN_TWO)
      throw new Error(`unexpected rpc ${method}`)
    })
    const store = createQuotaStore({ rpc })
    const r = await store.claimCheckin("cn", "cn:B")
    expect(r).toEqual({ ok: true, credit: 5, error: null })
    expect(calls).toEqual([
      { method: "checkinClaim", input: { site: "cn", accountId: "cn:B" } },
      { method: "read", input: { site: "cn", accountId: "cn:B" } },
    ])
  })

  it("claimTravel success calls travelClaim with accountId then refreshes", async () => {
    const { rpc, calls } = makeRpc(({ method, input }) => {
      if (method === "travelClaim") return { ok: true, credit: 50, error: null }
      if (method === "read") return quotaPayload(String(input.site), 100, SITES_CN_TWO)
      throw new Error(`unexpected rpc ${method}`)
    })
    const store = createQuotaStore({ rpc })
    const r = await store.claimTravel("cn", "cn:B")
    expect(r).toEqual({ ok: true, credit: 50, error: null })
    expect(calls).toEqual([
      { method: "travelClaim", input: { site: "cn", accountId: "cn:B" } },
      { method: "read", input: { site: "cn", accountId: "cn:B" } },
    ])
  })

  it("claimTravel without accountId sends only site", async () => {
    const { rpc, calls } = makeRpc(({ method, input }) => {
      if (method === "travelClaim") return { ok: true, credit: 50, error: null }
      if (method === "read") return quotaPayload(String(input.site), 100, SITES_CN_DEFAULT)
      throw new Error(`unexpected rpc ${method}`)
    })
    const store = createQuotaStore({ rpc })
    const r = await store.claimTravel("cn")
    expect(r).toEqual({ ok: true, credit: 50, error: null })
    expect(calls[0]).toEqual({ method: "travelClaim", input: { site: "cn" } })
  })

  it("claimTravel failure returns the error and does not refresh", async () => {
    const { rpc, calls } = makeRpc(({ method }) => {
      if (method === "travelClaim") return { ok: false, credit: 0, error: "upstream 500" }
      throw new Error(`unexpected rpc ${method}`)
    })
    const store = createQuotaStore({ rpc })
    const r = await store.claimTravel("cn", "cn:B")
    expect(r).toEqual({ ok: false, credit: 0, error: "upstream 500" })
    expect(calls).toEqual([{ method: "travelClaim", input: { site: "cn", accountId: "cn:B" } }])
  })

  it("claimTravel transport failure returns the error text", async () => {
    const { rpc } = makeRpc(() => {
      throw new Error("network down")
    })
    const store = createQuotaStore({ rpc })
    const r = await store.claimTravel("cn", "cn:B")
    expect(r.ok).toBe(false)
    expect(r.error).toContain("network down")
  })

  it("departTravel success calls travelDepart with accountId then refreshes", async () => {
    const { rpc, calls } = makeRpc(({ method, input }) => {
      if (method === "travelDepart") return { ok: true, error: null }
      if (method === "read") return quotaPayload(String(input.site), 100, SITES_CN_TWO)
      throw new Error(`unexpected rpc ${method}`)
    })
    const store = createQuotaStore({ rpc })
    const r = await store.departTravel("cn", "cn:B")
    expect(r).toEqual({ ok: true, error: null })
    expect(calls).toEqual([
      { method: "travelDepart", input: { site: "cn", accountId: "cn:B" } },
      { method: "read", input: { site: "cn", accountId: "cn:B" } },
    ])
  })

  it("departTravel failure returns the error and does not refresh", async () => {
    const { rpc, calls } = makeRpc(({ method }) => {
      if (method === "travelDepart") return { ok: false, error: "depart failed" }
      throw new Error(`unexpected rpc ${method}`)
    })
    const store = createQuotaStore({ rpc })
    const r = await store.departTravel("cn", "cn:B")
    expect(r).toEqual({ ok: false, error: "depart failed" })
    expect(calls).toEqual([{ method: "travelDepart", input: { site: "cn", accountId: "cn:B" } }])
  })
})

describe("store module surface", () => {
  it("exposes the view-site/account API Task 12 depends on", () => {
    const { rpc } = makeRpc(() => quotaPayload("cn", 100, SITES_CN_DEFAULT))
    const store = createQuotaStore({ rpc })
    for (const name of ["viewSite", "setViewSite", "displayAccount", "setViewAccount", "claimTravel", "departTravel"]) {
      expect(typeof store[name]).toBe("function")
    }
    expect(store.viewSite()).toBe("cn")
    expect(store.bootstrapSite).toBe(bootstrapSite)
  })

  it("idle current carries travel: null and sites fallback is preserved", async () => {
    const { rpc } = makeRpc(({ method, input }) => {
      if (method !== "read") throw new Error(`unexpected rpc ${method}`)
      if (input.site === "intl") throw new Error("no intl account")
      return quotaPayload("cn", 100, SITES_CN_DEFAULT, { travel: travelPayload("cn", "traveling", { arriveAt: 1700000000000 }) })
    })
    const store = createQuotaStore({ rpc })
    expect(store.read().travel).toBeNull()
    await store.refresh({ site: "cn" })
    expect(store.read().travel!.state).toBe("traveling")
    expect(store.read().travel!.arriveAt).toBe(1700000000000)
    // A failed read on the other site keeps the last known site list.
    await store.refresh({ site: "intl" })
    expect(store.read().sites).toEqual(SITES_CN_DEFAULT)
  })
})
