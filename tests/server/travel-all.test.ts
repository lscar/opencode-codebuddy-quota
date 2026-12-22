import { describe, expect, it } from "bun:test"
import type { AccountRef } from "../../src/server/checkin-all"
import type { SiteAuth } from "../../src/server/login"
import type { Site } from "../../src/shared"
import type { BuddyInfoResult, TravelStatusInfo } from "../../src/server/travel"
import {
  TRAVEL_LOCATION_ID,
  runTravelAll,
  type TravelAllDeps,
  type TravelArrivingEvent,
} from "../../src/server/travel-all"

const NOW = new Date(2026, 11, 21, 12).getTime() // local 2026-12-21
const DATE = "2026-12-21"

const mkAuth = (id: string, over: Partial<SiteAuth> = {}): SiteAuth => ({
  id, accessToken: "tok", refreshToken: "r", expiresAt: 0, refreshExpiresAt: 0,
  uid: id, enterpriseId: null, realmDomain: "", endpoint: "https://x", usageHost: "https://x",
  ...over,
})

const IDLE: TravelStatusInfo = {
  state: "idle", recordId: 0, dailyLimitReached: false, rewardCredit: 0,
  departAt: 0, arriveAt: 0, serverNow: 0, durationHours: 0,
}

const TRAVELING: TravelStatusInfo = {
  state: "traveling", recordId: 0, dailyLimitReached: false, rewardCredit: 0,
  departAt: 1000, arriveAt: 5000, serverNow: 1500, durationHours: 2,
}

const ARRIVED: TravelStatusInfo = {
  state: "arrived", recordId: 42, dailyLimitReached: false, rewardCredit: 8,
  departAt: 1000, arriveAt: 2000, serverNow: 1500, durationHours: 2,
}

interface HarnessOpts {
  accounts: AccountRef[]
  buddy?: (auth: SiteAuth) => Promise<BuddyInfoResult>
  status?: (auth: SiteAuth) => Promise<TravelStatusInfo>
  depart?: (auth: SiteAuth, locationId: number) => Promise<void>
  claim?: (auth: SiteAuth, recordId: number) => Promise<{ credit: number }>
  isTravelled?: (accountId: string, date: string) => boolean
  isClaimedToday?: (accountId: string, date: string) => boolean
  markThrows?: boolean
  fresh?: (site: Site, accountId: string) => Promise<SiteAuth>
}

function harness(opts: HarnessOpts) {
  const marks: Array<{ id: string; date: string }> = []
  const claimedMarks: Array<{ id: string; date: string; state: string; info?: unknown }> = []
  const onClaimedCalls: string[] = []
  const logs: string[] = []
  const departed: Array<{ id: string; locationId: number }> = []
  const claimed: Array<{ id: string; recordId: number }> = []
  const arriving: TravelArrivingEvent[] = []
  const freshCalls: Array<{ site: Site; accountId: string }> = []
  let changes = 0

  const buddyFn = opts.buddy ?? (async () => ({ hasBuddy: true, buddyName: "摸鱼喵" }))
  const statusFn = opts.status ?? (async () => IDLE)
  const departFn = opts.depart ?? (async () => {})
  const claimFn = opts.claim ?? (async () => ({ credit: 8 }))
  const freshFn = opts.fresh ?? (async (_site: Site, accountId: string) => mkAuth(accountId, { accessToken: `fresh-${accountId}` }))

  const deps: TravelAllDeps = {
    accounts: () => opts.accounts,
    fresh: async (site: Site, accountId: string) => {
      freshCalls.push({ site, accountId })
      return freshFn(site, accountId)
    },
    buddyInfo: async (auth: SiteAuth) => buddyFn(auth),
    travelStatus: async (auth: SiteAuth) => statusFn(auth),
    depart: async (auth: SiteAuth, locationId: number) => {
      departed.push({ id: auth.id, locationId })
      return departFn(auth, locationId)
    },
    claim: async (auth: SiteAuth, recordId: number) => {
      claimed.push({ id: auth.id, recordId })
      return claimFn(auth, recordId)
    },
    isTravelled: opts.isTravelled ?? (() => false),
    isClaimedToday: opts.isClaimedToday ?? (() => false),
    mark: (id: string, date: string) => { marks.push({ id, date }) },
    markClaimed: (id: string, date: string, info?: { arriveAt?: number; recordId?: number }) => {
      if (opts.markThrows) throw new Error("disk full")
      claimedMarks.push({ id, date, state: "claimed", info })
    },
    markTraveling: (id: string, date: string, info?: { arriveAt?: number; recordId?: number }) => {
      if (opts.markThrows) throw new Error("disk full")
      claimedMarks.push({ id, date, state: "traveling", info })
    },
    onClaimed: (id: string) => { onClaimedCalls.push(id) },
    now: () => NOW,
    log: (m: string) => { logs.push(m) },
    onArriving: (event: TravelArrivingEvent) => { arriving.push(event) },
    onChange: () => { changes += 1 },
  }
  return {
    deps, marks, claimedMarks, onClaimedCalls, logs, departed, claimed, arriving, freshCalls,
    changes: () => changes,
  }
}

describe("runTravelAll", () => {
  it("departs every idle CN account with a buddy and marks the departure day", async () => {
    const accounts: AccountRef[] = [
      { site: "cn", auth: mkAuth("cn:A") },
      { site: "cn", auth: mkAuth("cn:B") },
    ]
    const h = harness({ accounts })
    const outcomes = await runTravelAll(h.deps)

    expect(h.departed).toEqual([
      { id: "cn:A", locationId: TRAVEL_LOCATION_ID },
      { id: "cn:B", locationId: TRAVEL_LOCATION_ID },
    ])
    expect(h.marks).toEqual([
      { id: "cn:A", date: DATE },
      { id: "cn:B", date: DATE },
    ])
    expect(outcomes.map((o) => ({ accountId: o.accountId, action: o.action }))).toEqual([
      { accountId: "cn:A", action: "depart" },
      { accountId: "cn:B", action: "depart" },
    ])
    expect(h.logs.some((l) => l.includes("猫猫旅行已派出") && l.includes("cn:A"))).toBe(true)
    expect(h.changes()).toBe(1)
  })

  it("skips enterprise accounts and intl accounts entirely (no travel request)", async () => {
    const accounts: AccountRef[] = [
      { site: "cn", auth: mkAuth("cn:ent", { enterpriseId: "ent-1" }) },
      { site: "intl", auth: mkAuth("intl:A") },
      { site: "cn", auth: mkAuth("cn:A") },
    ]
    const h = harness({ accounts })
    const outcomes = await runTravelAll(h.deps)

    expect(h.freshCalls).toEqual([{ site: "cn", accountId: "cn:A" }])
    expect(h.departed.map((d) => d.id)).toEqual(["cn:A"])
    expect(outcomes.map((o) => o.accountId)).toEqual(["cn:A"])
  })

  it("skips accounts without a buddy", async () => {
    const accounts: AccountRef[] = [
      { site: "cn", auth: mkAuth("cn:A") },
      { site: "cn", auth: mkAuth("cn:B") },
    ]
    const h = harness({
      accounts,
      buddy: async (auth) => auth.id === "cn:A"
        ? { hasBuddy: false, buddyName: null }
        : { hasBuddy: true, buddyName: "摸鱼喵" },
    })
    const outcomes = await runTravelAll(h.deps)

    expect(h.departed.map((d) => d.id)).toEqual(["cn:B"])
    expect(h.marks.map((m) => m.id)).toEqual(["cn:B"])
    expect(outcomes.map((o) => ({ accountId: o.accountId, action: o.action }))).toEqual([
      { accountId: "cn:A", action: "skip" },
      { accountId: "cn:B", action: "depart" },
    ])
  })

  it("skips idle accounts already marked travelled today", async () => {
    const accounts: AccountRef[] = [
      { site: "cn", auth: mkAuth("cn:A") },
      { site: "cn", auth: mkAuth("cn:B") },
    ]
    const h = harness({ accounts, isTravelled: (id) => id === "cn:A" })
    const outcomes = await runTravelAll(h.deps)

    expect(h.departed.map((d) => d.id)).toEqual(["cn:B"])
    expect(h.marks.map((m) => m.id)).toEqual(["cn:B"])
    expect(outcomes[0]).toMatchObject({ accountId: "cn:A", action: "skip" })
    expect(h.arriving.map((e) => e.accountId)).toEqual(["cn:B"])
  })

  it("skips idle accounts when daily_limit_reached is true", async () => {
    const accounts: AccountRef[] = [{ site: "cn", auth: mkAuth("cn:A") }]
    const h = harness({
      accounts,
      status: async () => ({ ...IDLE, dailyLimitReached: true }),
    })
    const outcomes = await runTravelAll(h.deps)

    expect(h.departed).toEqual([])
    expect(h.marks).toEqual([])
    expect(h.arriving).toEqual([])
    expect(h.changes()).toBe(0)
    expect(outcomes[0]).toMatchObject({ accountId: "cn:A", action: "skip" })
  })

  it("claims arrived accounts even when a travel mark exists for today", async () => {
    const accounts: AccountRef[] = [{ site: "cn", auth: mkAuth("cn:A") }]
    const h = harness({
      accounts,
      isTravelled: () => true,
      status: async () => ARRIVED,
      claim: async () => ({ credit: 9 }),
    })
    const outcomes = await runTravelAll(h.deps)

    expect(h.claimed).toEqual([{ id: "cn:A", recordId: 42 }])
    expect(h.marks).toEqual([])
    expect(h.departed).toEqual([])
    expect(outcomes[0]).toMatchObject({ accountId: "cn:A", action: "claim" })
    expect(h.logs.some((l) => l.includes("旅行礼包领取成功") && l.includes("cn:A") && l.includes("+9"))).toBe(true)
    expect(h.changes()).toBe(1)
  })

  it("treats a business rejection on claim as a skip and marks claimed", async () => {
    const accounts: AccountRef[] = [
      { site: "cn", auth: mkAuth("cn:A") },
      { site: "cn", auth: mkAuth("cn:B") },
    ]
    const h = harness({
      accounts,
      status: async () => ARRIVED,
      claim: async (auth) => {
        if (auth.id === "cn:A") {
          throw await rejectedClaim()
        }
        return { credit: 8 }
      },
    })
    const outcomes = await runTravelAll(h.deps)

    expect(outcomes.map((o) => ({ accountId: o.accountId, action: o.action }))).toEqual([
      { accountId: "cn:A", action: "skip" },
      { accountId: "cn:B", action: "claim" },
    ])
    expect(h.logs.some((l) => l.includes("猫猫旅行失败") && l.includes("cn:A"))).toBe(false)
    expect(h.marks).toEqual([])
    expect(h.claimed.map((c) => c.id)).toEqual(["cn:A", "cn:B"])
    expect(h.claimedMarks.some((m) => m.id === "cn:A" && m.state === "claimed")).toBe(true)
  })

  it("traveling accounts are skipped (no depart, no claim)", async () => {
    const accounts: AccountRef[] = [{ site: "cn", auth: mkAuth("cn:A") }]
    const h = harness({ accounts, status: async () => TRAVELING })
    const outcomes = await runTravelAll(h.deps)

    expect(h.departed).toEqual([])
    expect(h.claimed).toEqual([])
    expect(h.marks).toEqual([])
    expect(h.changes()).toBe(0)
    expect(outcomes[0]).toMatchObject({ accountId: "cn:A", action: "skip" })
  })

  it("refreshes via fresh(site, id) and uses the fresh auth; never switches active account", async () => {
    const accounts: AccountRef[] = [{ site: "cn", auth: mkAuth("cn:A", { accessToken: "stale" }) }]
    let freshAuth: SiteAuth | null = null
    const seen: string[] = []
    const h = harness({
      accounts,
      fresh: async (site, accountId) => {
        expect(site).toBe("cn")
        const a = mkAuth(accountId, { accessToken: "fresh-token" })
        freshAuth = a
        return a
      },
      buddy: async (auth) => { seen.push(auth.accessToken); return { hasBuddy: true, buddyName: "摸鱼喵" } },
      status: async (auth) => { seen.push(auth.accessToken); return IDLE },
      depart: async (auth) => { seen.push(auth.accessToken) },
    })
    await runTravelAll(h.deps)

    expect(freshAuth).not.toBeNull()
    // buddyInfo, pre-depart status, depart, post-depart status
    expect(seen).toEqual(["fresh-token", "fresh-token", "fresh-token", "fresh-token"])
    expect(h.freshCalls).toEqual([{ site: "cn", accountId: "cn:A" }])
  })

  it("one account throwing does not block the others", async () => {
    const accounts: AccountRef[] = [
      { site: "cn", auth: mkAuth("cn:A") },
      { site: "cn", auth: mkAuth("cn:B") },
    ]
    const h = harness({
      accounts,
      status: async (auth) => {
        if (auth.id === "cn:A") throw new Error("boom")
        return IDLE
      },
    })
    const outcomes = await runTravelAll(h.deps)

    expect(h.departed.map((d) => d.id)).toEqual(["cn:B"])
    expect(outcomes.map((o) => ({ accountId: o.accountId, action: o.action }))).toEqual([
      { accountId: "cn:A", action: "skip" },
      { accountId: "cn:B", action: "depart" },
    ])
    expect(h.logs.some((l) => l.includes("猫猫旅行失败") && l.includes("cn:A") && l.includes("boom"))).toBe(true)
  })

  it("calls onArriving for departed/traveling accounts with arrive_at/server_now", async () => {
    const accounts: AccountRef[] = [
      { site: "cn", auth: mkAuth("cn:A") },
      { site: "cn", auth: mkAuth("cn:B") },
    ]
    const statusCalls: string[] = []
    const h = harness({
      accounts,
      status: async (auth) => {
        statusCalls.push(auth.id)
        if (auth.id === "cn:A") {
          // Pre-depart idle has no arrival time; post-depart status does.
          return statusCalls.filter((id) => id === "cn:A").length === 1
            ? IDLE
            : { ...TRAVELING, arriveAt: 9000, serverNow: 1500, durationHours: 3 }
        }
        return TRAVELING
      },
    })
    await runTravelAll(h.deps)

    expect(h.arriving).toEqual([
      { accountId: "cn:A", site: "cn", arriveAt: 9000, serverNow: 1500, durationHours: 3 },
      { accountId: "cn:B", site: "cn", arriveAt: 5000, serverNow: 1500, durationHours: 2 },
    ])
  })

  it("calls onArriving with arriveAt=0 when arrive_at is missing", async () => {
    const accounts: AccountRef[] = [{ site: "cn", auth: mkAuth("cn:A") }]
    const h = harness({ accounts, status: async () => IDLE })
    await runTravelAll(h.deps)

    expect(h.arriving).toEqual([
      { accountId: "cn:A", site: "cn", arriveAt: 0, serverNow: 0, durationHours: 0 },
    ])
  })

  it("re-fetches status after depart and passes the post-depart arrival info to onArriving", async () => {
    const accounts: AccountRef[] = [{ site: "cn", auth: mkAuth("cn:A") }]
    let statusCalls = 0
    const POST_DEPART: TravelStatusInfo = {
      state: "traveling", recordId: 7, dailyLimitReached: false, rewardCredit: 8,
      departAt: 1500, arriveAt: 1500 + 2 * 60 * 60 * 1000, serverNow: 1500, durationHours: 2,
    }
    const h = harness({
      accounts,
      status: async () => {
        statusCalls += 1
        return statusCalls === 1 ? IDLE : POST_DEPART
      },
    })
    await runTravelAll(h.deps)

    expect(statusCalls).toBe(2)
    expect(h.departed.map((d) => d.id)).toEqual(["cn:A"])
    expect(h.arriving).toEqual([{
      accountId: "cn:A", site: "cn",
      arriveAt: POST_DEPART.arriveAt, serverNow: POST_DEPART.serverNow, durationHours: POST_DEPART.durationHours,
    }])
  })

  it("passes post-depart durationHours fallback even when arrive_at is zero", async () => {
    const accounts: AccountRef[] = [{ site: "cn", auth: mkAuth("cn:A") }]
    let statusCalls = 0
    const h = harness({
      accounts,
      status: async () => {
        statusCalls += 1
        return statusCalls === 1
          ? IDLE
          : { ...TRAVELING, arriveAt: 0, serverNow: 1500, durationHours: 3 }
      },
    })
    await runTravelAll(h.deps)

    expect(h.arriving).toEqual([
      { accountId: "cn:A", site: "cn", arriveAt: 0, serverNow: 1500, durationHours: 3 },
    ])
  })

  it("skips a claimed-today account with zero API calls", async () => {
    const h = harness({ accounts: [{ site: "cn", auth: mkAuth("cn:A") }], isClaimedToday: () => true })
    const outcomes = await runTravelAll(h.deps)
    expect(h.freshCalls).toEqual([])
    expect(h.departed).toEqual([])
    expect(h.claimed).toEqual([])
    expect(outcomes).toEqual([{ accountId: "cn:A", action: "skip", note: "今日已完成" }])
  })

  it("persists claimed and cancels the timer when a trip is claimed at startup", async () => {
    const accounts: AccountRef[] = [{ site: "cn", auth: mkAuth("cn:A") }]
    const h = harness({ accounts, status: async () => ARRIVED })
    await runTravelAll(h.deps)
    expect(h.claimed).toEqual([{ id: "cn:A", recordId: 42 }])
    expect(h.claimedMarks.some((m) => m.id === "cn:A" && m.state === "claimed")).toBe(true)
    expect(h.onClaimedCalls).toEqual(["cn:A"])
  })

  it("does not turn a record-write failure into a travel failure or a second claim", async () => {
    const h = harness({
      accounts: [{ site: "cn", auth: mkAuth("cn:A") }],
      status: async () => ARRIVED,
      markThrows: true,
    })
    await runTravelAll(h.deps)
    expect(h.claimed.length).toBe(1)
    expect(h.logs.some((l) => l.includes("本地记录写入失败"))).toBe(true)
    expect(h.logs.some((l) => l.includes("猫猫旅行失败"))).toBe(false)
    // The timer must still be cancelled even when the record write fails.
    expect(h.onClaimedCalls).toEqual(["cn:A"])
  })
})

/** Build a real business-rejection error through the travel client so the
 *  orchestration test exercises the actual classifier rather than a fake. */
async function rejectedClaim(): Promise<unknown> {
  const { claimTravel } = await import("../../src/server/travel")
  const fetchImpl = (async () =>
    new Response(JSON.stringify({ code: 403, msg: "no unclaimed travel" }), { status: 403 })) as unknown as typeof fetch
  try {
    await claimTravel({ auth: mkAuth("cn:A"), recordId: 42, fetchImpl })
  } catch (err) {
    return err
  }
  throw new Error("expected claimTravel to throw")
}
