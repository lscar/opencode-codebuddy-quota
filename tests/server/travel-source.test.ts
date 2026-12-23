import { describe, expect, it } from "bun:test"
import { createTravelSource } from "../../src/server/travel-source"
import { localDate } from "../../src/server/checkin-record"
import type { SiteAuth } from "../../src/server/login"
import type { BuddyInfoResult, TravelStatusInfo } from "../../src/server/travel"
import { claimTravel, departTravel } from "../../src/server/travel"

const auth = (id = "cn:u1"): SiteAuth => ({
  id,
  accessToken: "jwt",
  refreshToken: "r1",
  expiresAt: 0,
  refreshExpiresAt: 0,
  uid: id.split(":")[1] ?? "u1",
  enterpriseId: null,
  realmDomain: "www.codebuddy.cn",
  endpoint: "https://copilot.tencent.com",
  usageHost: "https://www.codebuddy.cn",
})

const buddy = (over: Partial<BuddyInfoResult> = {}): BuddyInfoResult => ({
  hasBuddy: true,
  buddyName: "摸鱼喵",
  ...over,
})

const status = (over: Partial<TravelStatusInfo> = {}): TravelStatusInfo => ({
  state: "idle",
  recordId: 0,
  dailyLimitReached: false,
  rewardCredit: 0,
  departAt: 0,
  arriveAt: 0,
  serverNow: 0,
  durationHours: 0,
  ...over,
})

const DAY1 = 1_700_000_000_000
const DAY2 = DAY1 + 24 * 60 * 60 * 1000

/** Build a genuine TravelError (the class is private) so isTravelBusinessReject recognises it. */
const businessReject = async (kind: "claim" | "depart"): Promise<unknown> => {
  const fetchImpl = (async () =>
    new Response(JSON.stringify({ code: 400, msg: "no unclaimed travel" }), { status: 400 })) as unknown as typeof fetch
  try {
    if (kind === "claim") await claimTravel({ auth: auth(), recordId: 1, fetchImpl })
    else await departTravel({ auth: auth(), locationId: 1, fetchImpl })
  } catch (error) {
    return error
  }
  throw new Error("expected the upstream call to reject")
}

interface HarnessOpts {
  buddyInfo?: BuddyInfoResult
  statusQueue?: TravelStatusInfo[]
  fetchError?: Error
  fetchErrorOnCall?: number
  authError?: Error
  departError?: unknown
  claimError?: unknown
  markClaimedError?: Error
  claimedToday?: (id: string, date: string) => boolean
  beforeClaim?: () => void
}

function harness(opts: HarnessOpts = {}) {
  let current = DAY1
  const calls = {
    status: 0, auth: 0, depart: 0, claim: 0,
    markTravelled: 0, markClaimed: 0, isClaimedToday: 0,
    onChange: 0, onArriving: 0,
  }
  const travelled: Array<{ id: string; date: string }> = []
  const claimed: Array<{ id: string; date: string; info?: { arriveAt?: number; recordId?: number } }> = []
  const changes: string[] = []
  const arrivals: Array<{ accountId: string; site: "cn" | "intl"; arriveAt: number; serverNow: number; durationHours: number }> = []
  const statusSignals: Array<AbortSignal | undefined> = []
  let departLocation = 0
  let claimRecordId = 0
  const queue = opts.statusQueue ? [...opts.statusQueue] : null
  const source = createTravelSource({
    authForSite: async () => {
      calls.auth += 1
      if (opts.authError) throw opts.authError
      return auth()
    },
    fetchStatus: async (_auth, signal) => {
      calls.status += 1
      statusSignals.push(signal)
      if (opts.fetchError || calls.status === opts.fetchErrorOnCall) {
        throw opts.fetchError ?? new Error("status read exploded")
      }
      const next = queue && queue.length > 0 ? queue.shift()! : status()
      return { buddy: opts.buddyInfo ?? buddy(), status: next }
    },
    departTravel: async (_a, locationId) => {
      calls.depart += 1
      departLocation = locationId
      if (opts.departError) throw opts.departError
    },
    claimTravel: async (_a, recordId) => {
      calls.claim += 1
      claimRecordId = recordId
      opts.beforeClaim?.()
      if (opts.claimError) throw opts.claimError
      return { credit: 150 }
    },
    markTravelled: (id, date) => {
      calls.markTravelled += 1
      travelled.push({ id, date })
    },
    markClaimed: (id, date, info) => {
      calls.markClaimed += 1
      claimed.push({ id, date, info })
      if (opts.markClaimedError) throw opts.markClaimedError
    },
    isClaimedToday: (id, date) => {
      calls.isClaimedToday += 1
      return opts.claimedToday?.(id, date) ?? false
    },
    onChange: (id) => {
      calls.onChange += 1
      changes.push(id)
    },
    onArriving: (e) => {
      calls.onArriving += 1
      arrivals.push(e)
    },
    now: () => current,
  })
  return {
    source, calls, travelled, claimed, changes, arrivals, statusSignals,
    advance: (ms: number) => { current += ms },
    setNow: (t: number) => { current = t },
    get departLocation() { return departLocation },
    get claimRecordId() { return claimRecordId },
  }
}

describe("createTravelSource / read", () => {
  it("serves a second read from the 60s cache and refetches after expiry", async () => {
    const h = harness()
    await h.source.read("cn")
    await h.source.read("cn")
    expect(h.calls.status).toBe(1)
    h.advance(61_000)
    await h.source.read("cn")
    expect(h.calls.status).toBe(2)
  })

  it("single-flights concurrent reads for the same account", async () => {
    const h = harness()
    await Promise.all([h.source.read("cn"), h.source.read("cn")])
    expect(h.calls.status).toBe(1)
  })

  it("cools down after a failure instead of hammering upstream", async () => {
    const h = harness({ fetchError: new Error("upstream down") })
    const first = await h.source.read("cn")
    expect(first).toMatchObject({ active: false, state: "none", stale: true, error: "upstream down" })
    const second = await h.source.read("cn")
    expect(second.error).toBe("upstream down")
    expect(h.calls.status).toBe(1)
    h.advance(61_000)
    await h.source.read("cn")
    expect(h.calls.status).toBe(2)
  })

  it("passes the caller's signal to fetchStatus and treats an abort as a hidden stale reading", async () => {
    const h = harness({ fetchError: new Error("aborted") })
    const controller = new AbortController()
    const first = await h.source.read("cn", controller.signal)
    expect(first).toMatchObject({ active: false, stale: true, error: "aborted" })
    expect(h.statusSignals[0]).toBe(controller.signal)
  })

  it("never throws when authentication fails; returns a stale hidden reading", async () => {
    const h = harness({ authError: new Error("no account for cn") })
    await expect(h.source.read("cn")).resolves.toMatchObject({
      active: false, state: "none", stale: true, error: "no account for cn",
    })
  })

  it("resets a single account key; reset without accountId clears the whole site", async () => {
    const h = harness()
    await h.source.read("cn", undefined, "cn:u1")
    await h.source.read("cn", undefined, "cn:u2")
    expect(h.calls.status).toBe(2)
    h.source.reset("cn", "cn:u1")
    await h.source.read("cn", undefined, "cn:u1")
    await h.source.read("cn", undefined, "cn:u2")
    expect(h.calls.status).toBe(3)
    h.source.reset("cn")
    await h.source.read("cn", undefined, "cn:u1")
    await h.source.read("cn", undefined, "cn:u2")
    expect(h.calls.status).toBe(5)
  })

  it("does not call fetchStatus for intl and reports an inactive reading", async () => {
    const h = harness()
    const r = await h.source.read("intl")
    expect(r).toMatchObject({
      site: "intl", active: false, state: "none", stale: false, error: null,
      fetchedAt: null, recordId: 0, rewardCredit: 0, arriveAt: 0, serverNow: 0, durationHours: 0,
    })
    expect(h.calls.status).toBe(0)
    expect(h.calls.auth).toBe(0)
  })

  it("maps a real buddy's status into the reading", async () => {
    const h = harness({
      statusQueue: [status({
        state: "arrived", recordId: 42, rewardCredit: 150, arriveAt: 123,
        serverNow: 100, durationHours: 4, dailyLimitReached: true,
      })],
    })
    const r = await h.source.read("cn")
    expect(r).toMatchObject({
      site: "cn", active: true, state: "arrived", recordId: 42, rewardCredit: 150,
      arriveAt: 123, serverNow: 100, durationHours: 4, dailyLimitReached: true,
      stale: false, error: null,
    })
    expect(r.fetchedAt).not.toBeNull()
  })

  it("passes idle/traveling through and maps an unknown server state to none", async () => {
    const idle = harness({ statusQueue: [status({ state: "idle" })] })
    expect((await idle.source.read("cn")).state).toBe("idle")
    const travelling = harness({ statusQueue: [status({ state: "traveling" })] })
    expect((await travelling.source.read("cn")).state).toBe("traveling")
    const odd = harness({ statusQueue: [status({ state: "something-new" })] })
    const r = await odd.source.read("cn")
    expect(r.active).toBe(true)
    expect(r.state).toBe("none")
  })

  it("reports an inactive reading when the account has no buddy", async () => {
    const h = harness({ buddyInfo: buddy({ hasBuddy: false, buddyName: null }) })
    const r = await h.source.read("cn")
    expect(r).toMatchObject({
      active: false, state: "none", stale: false, error: null, fetchedAt: null,
      recordId: 0, rewardCredit: 0, arriveAt: 0, serverNow: 0, durationHours: 0,
    })
  })

  it("does not consult the local claimed flag when reading (read reflects server truth)", async () => {
    const h = harness({ claimedToday: () => true })
    await h.source.read("cn")
    expect(h.calls.status).toBe(1)
    expect(h.calls.isClaimedToday).toBe(0)
  })
})

describe("createTravelSource / claim", () => {
  it("re-reads status, claims with a fresh recordId, records and notifies", async () => {
    const h = harness({
      statusQueue: [status({ state: "arrived", recordId: 42, arriveAt: 555 })],
    })
    expect(await h.source.claim("cn", "cn:u1")).toEqual({ ok: true, credit: 150, error: null })
    expect(h.calls.status).toBe(1)
    expect(h.calls.claim).toBe(1)
    expect(h.claimRecordId).toBe(42)
    expect(h.claimed).toEqual([{
      id: "cn:u1", date: localDate(DAY1), info: { recordId: 42, arriveAt: 555 },
    }])
    expect(h.changes).toEqual(["cn:u1"])
    // claim invalidates its own cache: the next read goes back upstream.
    await h.source.read("cn")
    expect(h.calls.status).toBe(2)
  })

  it("short-circuits when already claimed today, without any upstream call", async () => {
    const h = harness({ claimedToday: () => true })
    expect(await h.source.claim("cn", "cn:u1")).toEqual({ ok: true, credit: 0, error: null })
    expect(h.calls.auth).toBe(0)
    expect(h.calls.status).toBe(0)
    expect(h.calls.claim).toBe(0)
  })

  it("does not claim when there is no arrived trip with a recordId", async () => {
    const idle = harness({ statusQueue: [status({ state: "idle" })] })
    expect(await idle.source.claim("cn", "cn:u1")).toEqual({ ok: true, credit: 0, error: null })
    expect(idle.calls.claim).toBe(0)
    const noId = harness({ statusQueue: [status({ state: "arrived", recordId: 0 })] })
    expect(await noId.source.claim("cn", "cn:u1")).toEqual({ ok: true, credit: 0, error: null })
    expect(noId.calls.claim).toBe(0)
  })

  it("treats a business rejection as success and still records the claim", async () => {
    const h = harness({
      statusQueue: [status({ state: "arrived", recordId: 42, arriveAt: 555 })],
      claimError: await businessReject("claim"),
    })
    expect(await h.source.claim("cn", "cn:u1")).toEqual({ ok: true, credit: 0, error: null })
    expect(h.claimed).toEqual([{ id: "cn:u1", date: localDate(DAY1), info: { recordId: 42 } }])
    expect(h.changes).toEqual(["cn:u1"])
  })

  it("propagates a real claim error as ok:false without recording", async () => {
    const h = harness({
      statusQueue: [status({ state: "arrived", recordId: 42 })],
      claimError: new Error("claim exploded"),
    })
    expect(await h.source.claim("cn", "cn:u1")).toEqual({
      ok: false, credit: 0, error: "claim exploded",
    })
    expect(h.calls.markClaimed).toBe(0)
    expect(h.calls.onChange).toBe(0)
  })

  it("returns ok when marking the claim locally fails, so an already-credited claim is not reported as failed", async () => {
    const h = harness({
      statusQueue: [status({ state: "arrived", recordId: 42, arriveAt: 555 })],
      markClaimedError: new Error("disk full"),
    })
    expect(await h.source.claim("cn", "cn:u1")).toEqual({ ok: true, credit: 150, error: null })
    expect(h.calls.markClaimed).toBe(1)
    expect(h.changes).toEqual(["cn:u1"])
    await h.source.read("cn", undefined, "cn:u1")
    expect(h.calls.status).toBe(2)
  })

  it("invalidates a stale arrived reading when the re-read shows no claimable trip", async () => {
    const h = harness({ statusQueue: [status({ state: "idle" })] })
    await h.source.read("cn", undefined, "cn:u1")
    expect(h.calls.status).toBe(1)
    expect(await h.source.claim("cn", "cn:u1")).toEqual({ ok: true, credit: 0, error: null })
    await h.source.read("cn", undefined, "cn:u1")
    expect(h.calls.status).toBe(3)
  })

  it("records the claim date at claim time, across midnight", async () => {
    const h = harness({
      statusQueue: [status({ state: "arrived", recordId: 7 })],
      beforeClaim: () => h.setNow(DAY2),
    })
    await h.source.claim("cn", "cn:u1")
    expect(h.claimed[0]?.date).toBe(localDate(DAY2))
  })
})

describe("createTravelSource / depart", () => {
  it("departs at location 1, only marks travelled, and arms the arrival timer from a re-read", async () => {
    const h = harness({
      // depart does not read status before departing; the only fetchStatus call
      // is the post-depart re-read that supplies onArriving's timing.
      statusQueue: [status({ state: "traveling", arriveAt: 999, serverNow: 888, durationHours: 4 })],
    })
    expect(await h.source.depart("cn", "cn:u1")).toEqual({ ok: true, error: null })
    expect(h.calls.depart).toBe(1)
    expect(h.departLocation).toBe(1)
    expect(h.travelled).toEqual([{ id: "cn:u1", date: localDate(DAY1) }])
    expect(h.calls.status).toBe(1)
    expect(h.arrivals).toEqual([{
      accountId: "cn:u1", site: "cn", arriveAt: 999, serverNow: 888, durationHours: 4,
    }])
    expect(h.calls.onChange).toBe(0)
  })

  it("invalidates the cached reading on a successful depart so the next read refetches", async () => {
    const h = harness({
      statusQueue: [
        status({ state: "idle" }),
        status({ state: "traveling", arriveAt: 999, serverNow: 888, durationHours: 4 }),
        status({ state: "traveling", arriveAt: 999, serverNow: 888, durationHours: 4 }),
      ],
    })
    expect((await h.source.read("cn", undefined, "cn:u1")).state).toBe("idle")
    expect(h.calls.status).toBe(1)
    expect(await h.source.depart("cn", "cn:u1")).toEqual({ ok: true, error: null })
    // The post-depart re-read is one call; the next read must go upstream again
    // rather than return the cached idle reading.
    const statusAfterDepart = h.calls.status
    const r = await h.source.read("cn", undefined, "cn:u1")
    expect(r.state).toBe("traveling")
    expect(h.calls.status).toBe(statusAfterDepart + 1)
  })

  it("treats a business rejection on depart as already departed and continues", async () => {
    const h = harness({
      departError: await businessReject("depart"),
      statusQueue: [status({ state: "traveling", arriveAt: 111, serverNow: 222, durationHours: 3 })],
    })
    expect(await h.source.depart("cn", "cn:u1")).toEqual({ ok: true, error: null })
    expect(h.travelled).toEqual([{ id: "cn:u1", date: localDate(DAY1) }])
    expect(h.arrivals).toEqual([{
      accountId: "cn:u1", site: "cn", arriveAt: 111, serverNow: 222, durationHours: 3,
    }])
  })

  it("propagates a real depart error without marking or scheduling", async () => {
    const h = harness({ departError: new Error("depart exploded") })
    expect(await h.source.depart("cn", "cn:u1")).toEqual({ ok: false, error: "depart exploded" })
    expect(h.calls.markTravelled).toBe(0)
    expect(h.calls.status).toBe(0)
    expect(h.calls.onArriving).toBe(0)
  })

  it("returns ok:false when authentication fails on depart", async () => {
    const h = harness({ authError: new Error("no account for cn") })
    expect(await h.source.depart("cn", "cn:u1")).toEqual({ ok: false, error: "no account for cn" })
    expect(h.calls.markTravelled).toBe(0)
    expect(h.calls.onArriving).toBe(0)
  })

  it("returns ok:false when authentication fails on claim", async () => {
    const h = harness({ authError: new Error("no account for cn") })
    expect(await h.source.claim("cn", "cn:u1")).toEqual({ ok: false, credit: 0, error: "no account for cn" })
    expect(h.calls.claim).toBe(0)
  })

  it("still calls onArriving with zeros when the post-depart re-read fails", async () => {
    const h = harness({ fetchErrorOnCall: 1 })
    expect(await h.source.depart("cn", "cn:u1")).toEqual({ ok: true, error: null })
    expect(h.travelled).toHaveLength(1)
    expect(h.arrivals).toEqual([{
      accountId: "cn:u1", site: "cn", arriveAt: 0, serverNow: 0, durationHours: 0,
    }])
  })
})
