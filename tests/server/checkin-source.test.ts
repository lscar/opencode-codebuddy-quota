import { describe, expect, it } from "bun:test"
import { createCheckinSource } from "../../src/server/checkin-source"
import type { ClaimResult, CheckinStatus } from "../../src/server/checkin"
import type { SiteAuth } from "../../src/server/login"
import type { Site } from "../../src/shared"

const auth: SiteAuth = {
  id: "cn:u1", accessToken: "jwt", refreshToken: "r1",
  expiresAt: 0, refreshExpiresAt: 0, uid: "u1", enterpriseId: null,
  realmDomain: "www.codebuddy.cn", endpoint: "https://copilot.tencent.com",
  usageHost: "https://www.codebuddy.cn",
}

const status = (over: Partial<CheckinStatus> = {}): CheckinStatus => ({
  active: true, checkedInToday: false, credit: null, ...over,
})

function harness(opts: {
  statusOverrides?: Partial<CheckinStatus>
  claim?: () => Promise<ClaimResult>
  authForSite?: () => Promise<SiteAuth>
  now?: () => number
} = {}) {
  const calls = { status: 0, claim: 0, auth: 0, checked: 0 }
  let current = 0
  const source = createCheckinSource({
    authForSite: async () => {
      calls.auth += 1
      return opts.authForSite ? opts.authForSite() : auth
    },
    fetchStatus: async () => {
      calls.status += 1
      return status(opts.statusOverrides)
    },
    claim: async () => {
      calls.claim += 1
      return opts.claim ? opts.claim() : { ok: true, alreadyCheckedIn: false, credit: 150 }
    },
    now: () => current,
    onChecked: () => { calls.checked += 1 },
  })
  return { source, calls, advance: (ms: number) => { current += ms } }
}

describe("createCheckinSource", () => {
  it("serves a second read from the 60s cache", async () => {
    const h = harness()
    await h.source.read("cn")
    await h.source.read("cn")
    expect(h.calls.status).toBe(1)
  })

  it("refetches after the cache expires", async () => {
    const h = harness()
    await h.source.read("cn")
    h.advance(61_000)
    await h.source.read("cn")
    expect(h.calls.status).toBe(2)
  })

  it("cools down after a failure instead of hammering upstream", async () => {
    const h = harness({ authForSite: () => Promise.reject(new Error("no account for cn")) })
    const first = await h.source.read("cn")
    expect(first.error).toContain("no account")
    const second = await h.source.read("cn")
    expect(second.error).toContain("no account")
    expect(h.calls.auth).toBe(1)
  })

  it("never throws when the token cannot be obtained", async () => {
    const h = harness({ authForSite: () => Promise.reject(new Error("boom")) })
    await expect(h.source.read("cn")).resolves.toMatchObject({ active: false, error: "boom" })
  })

  it("claims only when the activity is open and today is unchecked", async () => {
    const h = harness()
    expect(await h.source.claim("cn")).toEqual({ ok: true, alreadyCheckedIn: false, credit: 150 })
    expect(h.calls.claim).toBe(1)
    expect(h.calls.checked).toBe(1)
  })

  it("does not claim when the site has no activity (the intl case)", async () => {
    const src = createCheckinSource({
      authForSite: async () => auth,
      fetchStatus: async () => status({ active: false }),
      claim: async () => { throw new Error("must not be called") },
    })
    expect(await src.claim("intl")).toEqual({ ok: false, unavailable: true })
  })

  it("does not claim when today is already checked in", async () => {
    const src = createCheckinSource({
      authForSite: async () => auth,
      fetchStatus: async () => status({ checkedInToday: true }),
      claim: async () => { throw new Error("must not be called") },
    })
    expect(await src.claim("cn")).toEqual({ ok: true, alreadyCheckedIn: true, credit: 0 })
  })

  it("updates the cache after a successful claim", async () => {
    const h = harness()
    await h.source.claim("cn")
    const after = await h.source.read("cn")
    expect(after.checkedInToday).toBe(true)
    expect(after.credit).toBe(150)
    expect(h.calls.status).toBe(1)
  })

  it("single-flights concurrent reads", async () => {
    const h = harness()
    await Promise.all([h.source.read("cn"), h.source.read("cn")])
    expect(h.calls.status).toBe(1)
  })

  it("reset forces the next read to hit upstream again", async () => {
    const h = harness()
    await h.source.read("cn")
    h.source.reset("cn")
    await h.source.read("cn")
    expect(h.calls.status).toBe(2)
  })

  it("a result that lands after reset is not written into the cache", async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    let calls = 0
    const src = createCheckinSource({
      authForSite: async () => auth,
      fetchStatus: async () => {
        calls += 1
        if (calls === 1) {
          await gate
          return status({ active: true, checkedInToday: false })
        }
        return status({ active: true, checkedInToday: true })
      },
    })
    const stale = src.read("cn")
    src.reset("cn")
    const fresh = src.read("cn")
    release()
    await Promise.all([stale, fresh])
    // The fresh read's value owns the cache; the stale one must not overwrite it.
    expect((await src.read("cn")).checkedInToday).toBe(true)
    expect(calls).toBe(2)
  })

  it("passes the claim's own account id to onChecked, not a later one", async () => {
    let currentId = "cn:u1"
    const checked: string[] = []
    const src = createCheckinSource({
      authForSite: async () => ({ ...auth, id: currentId }),
      fetchStatus: async () => status({ active: true, checkedInToday: false }),
      claim: async () => {
        currentId = "cn:u2" // account switches while the claim request is in flight
        return { ok: true as const, alreadyCheckedIn: false, credit: 150 }
      },
      onChecked: (_site, accountId) => { checked.push(accountId) },
    })
    await src.claim("cn")
    expect(checked).toEqual(["cn:u1"])
  })

  it("does not call upstream at all for a site with no activity", async () => {
    let statusCalls = 0
    const src = createCheckinSource({
      authForSite: async () => auth,
      fetchStatus: async () => { statusCalls += 1; return status() },
    })
    const r = await src.read("intl")
    expect(r.active).toBe(false)
    expect(r.error).toBeNull()
    expect(statusCalls).toBe(0)
  })

  it("isolates the cache by account: two accounts fetch their own status without overwriting each other", async () => {
    const authCalls: Array<{ site: Site; accountId?: string }> = []
    const statusCalls: SiteAuth[] = []
    const src = createCheckinSource({
      authForSite: async (site, accountId) => {
        authCalls.push({ site, accountId })
        return { ...auth, id: accountId ?? site }
      },
      fetchStatus: async ({ auth: a }) => {
        statusCalls.push(a)
        return status({ checkedInToday: a.id === "cn:A" })
      },
    })
    const a = await src.read("cn", undefined, "cn:A")
    const b = await src.read("cn", undefined, "cn:B")
    expect(a.checkedInToday).toBe(true)
    expect(b.checkedInToday).toBe(false)
    expect(authCalls).toEqual([
      { site: "cn", accountId: "cn:A" },
      { site: "cn", accountId: "cn:B" },
    ])
    expect(statusCalls.map((a) => a.id)).toEqual(["cn:A", "cn:B"])
    // Second reads hit each account's own cache; neither overwrites the other.
    const a2 = await src.read("cn", undefined, "cn:A")
    const b2 = await src.read("cn", undefined, "cn:B")
    expect(a2.checkedInToday).toBe(true)
    expect(b2.checkedInToday).toBe(false)
    expect(authCalls.length).toBe(2)
  })

  it("claim(site, accountId) uses that account's reading and reports its id to onChecked", async () => {
    const checked: string[] = []
    const src = createCheckinSource({
      authForSite: async (_site, accountId) => ({ ...auth, id: accountId ?? "cn" }),
      fetchStatus: async () => status({ active: true, checkedInToday: false }),
      claim: async () => ({ ok: true as const, alreadyCheckedIn: false, credit: 150 }),
      onChecked: (site, accountId) => { checked.push(`${site}:${accountId}`) },
    })
    expect(await src.claim("cn", "cn:B")).toEqual({ ok: true, alreadyCheckedIn: false, credit: 150 })
    expect(checked).toEqual(["cn:cn:B"])
    // B's cache now holds the claimed reading; A was never populated from B's claim.
    const b = await src.read("cn", undefined, "cn:B")
    expect(b.checkedInToday).toBe(true)
    expect(b.credit).toBe(150)
  })

  it("reset(site, accountId) clears only that account's cache", async () => {
    let statusCalls = 0
    const src = createCheckinSource({
      authForSite: async (_site, accountId) => ({ ...auth, id: accountId ?? "cn" }),
      fetchStatus: async () => { statusCalls += 1; return status({ checkedInToday: statusCalls === 1 }) },
    })
    const a = await src.read("cn", undefined, "cn:A") // statusCalls=1 -> checkedInToday true
    const b = await src.read("cn", undefined, "cn:B") // statusCalls=2 -> checkedInToday false
    expect(a.checkedInToday).toBe(true)
    expect(b.checkedInToday).toBe(false)
    src.reset("cn", "cn:A")
    // B must still be served from its own untouched cache (no upstream call).
    const b2 = await src.read("cn", undefined, "cn:B")
    expect(b2.checkedInToday).toBe(false)
    expect(statusCalls).toBe(2)
    // A must refetch after its cache was reset; statusCalls=3 -> checkedInToday false.
    const a2 = await src.read("cn", undefined, "cn:A")
    expect(a2.checkedInToday).toBe(false)
    expect(statusCalls).toBe(3)
  })
})
