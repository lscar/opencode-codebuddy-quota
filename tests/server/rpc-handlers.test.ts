import { describe, expect, it } from "bun:test"
import { makeRpcHandlers, type HandlerDeps } from "../../src/server/rpc-handlers"
import { createTokenStore, type TokenCache, type TokenStore } from "../../src/server/token-store"
import type { QuotaSource, Reading } from "../../src/server/quota-source"
import type { CheckinReading, CheckinSource } from "../../src/server/checkin-source"
import type { ClaimResult } from "../../src/server/checkin"
import type { RateLimitStore, StoredRateLimitInfo } from "../../src/server/rate-limit-store"
import type { TravelSource } from "../../src/server/travel-source"
import { toTravelState, type TravelReading } from "../../src/server/wire"
import { localDate } from "../../src/server/checkin-record"
import type { SiteAuth } from "../../src/server/login"
import type { Site } from "../../src/shared"

const auth = (site: Site, uid: string): SiteAuth => ({
  id: `${site}:${uid}`,
  accessToken: `access-${uid}`,
  refreshToken: `refresh-${uid}`,
  expiresAt: Date.now() + 3_600_000,
  refreshExpiresAt: Date.now() + 86_400_000,
  uid,
  enterpriseId: null,
  realmDomain: site === "cn" ? "www.codebuddy.cn" : "www.codebuddy.ai",
  endpoint: site === "cn" ? "https://copilot.tencent.com" : "https://www.codebuddy.ai",
  usageHost: site === "cn" ? "https://www.codebuddy.cn" : "https://www.codebuddy.ai",
})

const numbers = (): Reading => ({
  remaining: 6000, used: 1000, total: 7000,
  cycleStart: null, cycleEnd: null, resetAt: null,
  fetchedAt: "2026-12-22T00:00:00.000Z", stale: false, error: null, cached: false, ageSeconds: 0,
})

const checkinReading = (): CheckinReading => ({
  site: "cn", active: true, checkedInToday: false, credit: null,
  fetchedAt: "2026-12-22T00:00:00.000Z", stale: false, error: null,
})

const travelReading = (): TravelReading => ({
  site: "cn", active: true, state: "arrived", recordId: 42, rewardCredit: 150,
  arriveAt: 1_800_000_000_000, serverNow: 1_800_000_000_000, durationHours: 4,
  dailyLimitReached: false, fetchedAt: "2026-12-22T00:00:00.000Z", stale: false, error: null,
})

const rateLimit = (accountId: string): StoredRateLimitInfo => ({
  site: "cn", accountId, model: "m1", message: "limited", unlockAt: null, retryAfter: null, at: 0,
})

interface ReadCall {
  site: Site
  signal?: AbortSignal
  accountId?: string
}
interface ResetCall {
  site: Site
  accountId?: string
}
interface ClearCall {
  site: Site
  accountId?: string
}
interface ListCall {
  site: Site
  accountId: string
}

interface Harness {
  handlers: ReturnType<typeof makeRpcHandlers>
  store: TokenStore
  sourceReads: ReadCall[]
  clears: ClearCall[]
  checkinReads: ReadCall[]
  checkinClaims: Array<{ site: Site; accountId?: string }>
  checkinResets: ResetCall[]
  travelReads: ReadCall[]
  travelClaims: Array<{ site: Site; accountId?: string }>
  travelDeparts: Array<{ site: Site; accountId?: string }>
  travelResets: ResetCall[]
  rateLists: ListCall[]
  checkedIds: string[]
  claimedIds: string[]
  logs: string[]
}

function harness(over: {
  cache?: TokenCache
  sourceRead?: (call: ReadCall) => Promise<Reading>
  travelRead?: (call: ReadCall) => Promise<TravelReading>
  travelClaimResult?: { ok: boolean; credit: number; error: string | null }
  travelDepartResult?: { ok: boolean; error: string | null }
  checkinClaimResult?: ClaimResult
  isChecked?: (accountId: string, date: string) => boolean
  isClaimedToday?: (accountId: string, date: string) => boolean
  withTravel?: boolean
  withCheckin?: boolean
  withRateLimits?: boolean
} = {}): Harness {
  const cache: TokenCache = over.cache ?? {
    accounts: { cn: [auth("cn", "A"), auth("cn", "B")], intl: [auth("intl", "I")] },
    activeId: { cn: "cn:A", intl: "intl:I" },
    aliases: {},
  }
  const store = createTokenStore({ load: () => cache, persist: () => {} })
  const sourceReads: ReadCall[] = []
  const clears: ClearCall[] = []
  const checkinReads: ReadCall[] = []
  const checkinClaims: Array<{ site: Site; accountId?: string }> = []
  const checkinResets: ResetCall[] = []
  const travelReads: ReadCall[] = []
  const travelClaims: Array<{ site: Site; accountId?: string }> = []
  const travelDeparts: Array<{ site: Site; accountId?: string }> = []
  const travelResets: ResetCall[] = []
  const rateLists: ListCall[] = []
  const checkedIds: string[] = []
  const claimedIds: string[] = []
  const logs: string[] = []

  const source: QuotaSource = {
    read: (site, signal, accountId) => {
      sourceReads.push({ site, signal, accountId })
      return over.sourceRead ? over.sourceRead({ site, signal, accountId }) : Promise.resolve(numbers())
    },
    clearFailure: (site, accountId) => { clears.push({ site, accountId }) },
  }
  const checkin: CheckinSource = {
    read: (site, signal, accountId) => {
      checkinReads.push({ site, signal, accountId })
      return Promise.resolve(checkinReading())
    },
    claim: (site, accountId) => {
      checkinClaims.push({ site, accountId })
      return Promise.resolve(over.checkinClaimResult ?? { ok: true as const, alreadyCheckedIn: false, credit: 150 })
    },
    reset: (site, accountId) => { checkinResets.push({ site, accountId }) },
  }
  const rateLimitStore: RateLimitStore = {
    record: () => {},
    list: (site, accountId) => {
      rateLists.push({ site, accountId })
      return over.withRateLimits ? [rateLimit(accountId)] : []
    },
    clear: () => {},
  }
  const travel: TravelSource = {
    read: (site, signal, accountId) => {
      travelReads.push({ site, signal, accountId })
      return over.travelRead ? over.travelRead({ site, signal, accountId }) : Promise.resolve(travelReading())
    },
    claim: (site, accountId) => {
      travelClaims.push({ site, accountId })
      return Promise.resolve(over.travelClaimResult ?? { ok: true, credit: 200, error: null })
    },
    depart: (site, accountId) => {
      travelDeparts.push({ site, accountId })
      return Promise.resolve(over.travelDepartResult ?? { ok: true, error: null })
    },
    reset: (site, accountId) => { travelResets.push({ site, accountId }) },
  }

  const deps: HandlerDeps = {
    store,
    source,
    log: (message) => { logs.push(message) },
    checkin: over.withCheckin === false ? undefined : checkin,
    checkinRecord: () => ({
      isChecked: (accountId, date) => {
        checkedIds.push(accountId)
        return over.isChecked ? over.isChecked(accountId, date) : false
      },
    }),
    rateLimitStore: over.withRateLimits === false ? undefined : rateLimitStore,
    travel: over.withTravel === false ? undefined : travel,
    travelRecord: () => ({
      isClaimedToday: (accountId, date) => {
        claimedIds.push(accountId)
        return over.isClaimedToday ? over.isClaimedToday(accountId, date) : false
      },
    }),
    performLogin: async (site) => auth(site, "C"),
  }
  return {
    handlers: makeRpcHandlers(deps),
    store,
    sourceReads, clears, checkinReads, checkinClaims, checkinResets,
    travelReads, travelClaims, travelDeparts, travelResets,
    rateLists, checkedIds, claimedIds, logs,
  }
}

const signal = () => new AbortController().signal

describe("rpc-handlers account-scoped read", () => {
  it("reads quota, check-in, rate limits and travel by display accountId", async () => {
    const s = signal()
    const h = harness({ withRateLimits: true })
    const out = await h.handlers.read({ site: "cn", accountId: "cn:B" }, { signal: s })

    expect(h.sourceReads).toEqual([{ site: "cn", signal: s, accountId: "cn:B" }])
    expect(h.checkinReads).toEqual([{ site: "cn", signal: s, accountId: "cn:B" }])
    expect(h.rateLists).toEqual([{ site: "cn", accountId: "cn:B" }])
    expect(h.travelReads).toEqual([{ site: "cn", signal: s, accountId: "cn:B" }])
    expect(h.checkedIds).toEqual(["cn:B"])
    expect(h.claimedIds).toEqual(["cn:B"])
    expect(out.rateLimits).toEqual([{
      site: "cn", accountId: "cn:B", model: "m1", message: "limited", unlockAt: null,
    }])
    expect(out.travel).toEqual(toTravelState(travelReading(), false))
  })

  it("does not merge A's local check-in or claimed marks into B", async () => {
    const today = localDate(Date.now())
    const h = harness({
      isChecked: (id) => id === "cn:A",
      isClaimedToday: (id, date) => id === "cn:A" && date === today,
    })
    const out = await h.handlers.read({ site: "cn", accountId: "cn:B" }, { signal: signal() })

    expect(h.checkedIds).toEqual(["cn:B"])
    expect(h.claimedIds).toEqual(["cn:B"])
    expect(out.checkin).toMatchObject({ active: true, pending: true, checkedInToday: false })
    expect(out.travel).toMatchObject({ state: "arrived", canClaim: true, canDepart: false })
  })

  it("falls back to the active account when accountId is invalid or from another site", async () => {
    const s = signal()
    const h = harness({ withRateLimits: true })
    for (const bad of ["intl:X", "cn:unknown", "cn:A-extra", 123, null]) {
      const out = await h.handlers.read({ site: "cn", accountId: bad }, { signal: s })
      expect(out.remaining).toBe(6000)
    }
    expect(h.sourceReads.length).toBe(5)
    for (const call of h.sourceReads) expect(call.accountId).toBe("cn:A")
    expect(h.checkinReads.map((c) => c.accountId)).toEqual(["cn:A", "cn:A", "cn:A", "cn:A", "cn:A"])
    expect(h.rateLists.map((c) => c.accountId)).toEqual(["cn:A", "cn:A", "cn:A", "cn:A", "cn:A"])
    expect(h.travelReads.map((c) => c.accountId)).toEqual(["cn:A", "cn:A", "cn:A", "cn:A", "cn:A"])
    expect(h.checkedIds).toEqual(["cn:A", "cn:A", "cn:A", "cn:A", "cn:A"])
    expect(h.claimedIds).toEqual(["cn:A", "cn:A", "cn:A", "cn:A", "cn:A"])
  })

  it("survives a travel source that throws without losing the quota reading", async () => {
    const h = harness({
      travelRead: async () => { throw new Error("travel boom") },
    })
    const out = await h.handlers.read({ site: "cn", accountId: "cn:B" }, { signal: signal() })
    expect(out.remaining).toBe(6000)
    expect(out.checkin?.pending).toBe(true)
    expect(out.travel).toBeNull()
    expect(h.logs).toContain("travel state failed: travel boom")
  })

  it("returns travel:null when no travel source is injected", async () => {
    const h = harness({ withTravel: false })
    const out = await h.handlers.read({ site: "cn" }, { signal: signal() })
    expect(out.travel).toBeNull()
  })

  it("reports site availability from a post-read store snapshot, not the pre-read one", async () => {
    // Mirror production: ensureFresh reassigns the store cache while the
    // source read is in flight (token rotation / refresh flagged failed), so a
    // snapshot taken before the await would show a stale "needs login" state.
    const cn = auth("cn", "A")
    const cnB = auth("cn", "B")
    const intl = auth("intl", "I")
    const before: TokenCache = {
      accounts: { cn: [cn], intl: [intl] },
      activeId: { cn: "cn:A", intl: "intl:I" },
      aliases: {},
    }
    const after: TokenCache = {
      accounts: { cn: [cnB, cn], intl: [intl] },
      activeId: { cn: "cn:B", intl: "intl:I" },
      aliases: { "cn:B": "Bee" },
    }
    let current = before
    const store = createTokenStore({ load: () => current, persist: () => {} })
    const logs: string[] = []
    const source: QuotaSource = {
      read: () => {
        current = after
        // Mirror production ensureFresh: reassign the store's cache snapshot.
        store.reload()
        return Promise.resolve(numbers())
      },
      clearFailure: () => {},
    }
    const handlers = makeRpcHandlers({ store, source, log: (m) => { logs.push(m) } })
    const out = await handlers.read({ site: "cn", accountId: "cn:A" }, { signal: signal() })
    const cnSite = out.sites.find((s) => s.site === "cn")
    expect(cnSite?.activeId).toBe("cn:B")
    expect(cnSite?.accounts).toEqual([
      { id: "cn:B", label: "Bee" },
      { id: "cn:A", label: "A" },
    ])
  })
})

describe("rpc-handlers claim handlers", () => {
  it("checkinClaim claims and clears the displayed account, not the active one", async () => {
    const h = harness()
    const out = await h.handlers.checkinClaim({ site: "cn", accountId: "cn:B" })
    expect(out).toEqual({ ok: true, alreadyCheckedIn: false, credit: 150, error: null })
    expect(h.checkinClaims).toEqual([{ site: "cn", accountId: "cn:B" }])
    expect(h.clears).toEqual([{ site: "cn", accountId: "cn:B" }])
  })

  it("checkinClaim falls back to the active account on an invalid accountId", async () => {
    const h = harness()
    const out = await h.handlers.checkinClaim({ site: "cn", accountId: "intl:X" })
    expect(out.ok).toBe(true)
    expect(h.checkinClaims).toEqual([{ site: "cn", accountId: "cn:A" }])
    expect(h.clears).toEqual([{ site: "cn", accountId: "cn:A" }])
  })

  it("checkinClaim keeps unavailable semantics without clearing the failure cache", async () => {
    const h = harness({
      checkinClaimResult: { ok: false, unavailable: true },
    })
    const out = await h.handlers.checkinClaim({ site: "cn", accountId: "cn:B" })
    expect(out).toEqual({ ok: false, alreadyCheckedIn: false, credit: 0, error: null })
    expect(h.clears).toEqual([])
  })

  it("travelClaim claims the displayed account, clears failure cache and returns credit", async () => {
    const h = harness()
    const out = await h.handlers.travelClaim({ site: "cn", accountId: "cn:B" })
    expect(out).toEqual({ ok: true, credit: 200, error: null })
    expect(h.travelClaims).toEqual([{ site: "cn", accountId: "cn:B" }])
    expect(h.clears).toEqual([{ site: "cn", accountId: "cn:B" }])
  })

  it("travelClaim returns the error and does not clear failure cache on failure", async () => {
    const h = harness({
      travelClaimResult: { ok: false, credit: 0, error: "upstream 500" },
    })
    const out = await h.handlers.travelClaim({ site: "cn", accountId: "cn:B" })
    expect(out).toEqual({ ok: false, credit: 0, error: "upstream 500" })
    expect(h.travelClaims).toEqual([{ site: "cn", accountId: "cn:B" }])
    expect(h.clears).toEqual([])
    expect(h.logs).toContain("cn travel claim failed: upstream 500")
  })

  it("travelClaim logs a business failure with no error message as unknown", async () => {
    const h = harness({
      travelClaimResult: { ok: false, credit: 0, error: null },
    })
    const out = await h.handlers.travelClaim({ site: "cn", accountId: "cn:B" })
    expect(out).toEqual({ ok: false, credit: 0, error: null })
    expect(h.logs).toContain("cn travel claim failed: unknown")
  })

  it("travelClaim rejects an invalid site and an unavailable travel source", async () => {
    const h = harness()
    expect(await h.handlers.travelClaim({ site: "xx" })).toEqual({
      ok: false, credit: 0, error: "site is required",
    })
    const noTravel = harness({ withTravel: false })
    expect(await noTravel.handlers.travelClaim({ site: "cn", accountId: "cn:B" })).toEqual({
      ok: false, credit: 0, error: "travel is unavailable",
    })
    expect(noTravel.clears).toEqual([])
  })

  it("travelDepart departs the displayed account without clearing the failure cache", async () => {
    const h = harness()
    const out = await h.handlers.travelDepart({ site: "cn", accountId: "cn:B" })
    expect(out).toEqual({ ok: true, error: null })
    expect(h.travelDeparts).toEqual([{ site: "cn", accountId: "cn:B" }])
    expect(h.clears).toEqual([])
  })

  it("travelDepart returns errors, unavailable and invalid site cleanly", async () => {
    const h = harness({ travelDepartResult: { ok: false, error: "depart failed" } })
    expect(await h.handlers.travelDepart({ site: "cn", accountId: "cn:B" })).toEqual({
      ok: false, error: "depart failed",
    })
    expect(await h.handlers.travelDepart({ site: "xx" })).toEqual({
      ok: false, error: "site is required",
    })
    const noTravel = harness({ withTravel: false })
    expect(await noTravel.handlers.travelDepart({ site: "cn", accountId: "cn:B" })).toEqual({
      ok: false, error: "travel is unavailable",
    })
    expect(noTravel.travelDeparts).toEqual([])
  })
})

describe("rpc-handlers account lifecycle cache resets", () => {
  it("login clears per-account caches for the newly authenticated id", async () => {
    const h = harness()
    const out = await h.handlers.login({ site: "cn" })
    expect(out.ok).toBe(true)
    expect(h.clears).toEqual([{ site: "cn", accountId: "cn:C" }])
    expect(h.checkinResets).toEqual([{ site: "cn", accountId: "cn:C" }])
    expect(h.travelResets).toEqual([{ site: "cn", accountId: "cn:C" }])
  })

  it("removeAccount clears per-account caches for the removed id", async () => {
    const h = harness()
    const out = await h.handlers.removeAccount({ site: "cn", id: "cn:B" })
    expect(out.ok).toBe(true)
    expect(h.clears).toEqual([{ site: "cn", accountId: "cn:B" }])
    expect(h.checkinResets).toEqual([{ site: "cn", accountId: "cn:B" }])
    expect(h.travelResets).toEqual([{ site: "cn", accountId: "cn:B" }])
  })

  it("switchAccount does not clear account-scoped caches", async () => {
    const h = harness()
    const out = await h.handlers.switchAccount({ site: "cn", id: "cn:B" })
    expect(out.ok).toBe(true)
    expect(h.store.all().activeId.cn).toBe("cn:B")
    expect(h.clears).toEqual([])
    expect(h.checkinResets).toEqual([])
    expect(h.travelResets).toEqual([])
  })
})
