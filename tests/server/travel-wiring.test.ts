import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AccountRef } from "../../src/server/checkin-all"
import type { SiteAuth } from "../../src/server/login"
import type { BuddyInfoResult, TravelStatusInfo } from "../../src/server/travel"
import type { Site } from "../../src/shared"
import type { TravelWiringDeps } from "../../src/server/travel-wiring"
import { createTravelWiring } from "../../src/server/travel-wiring"

const NOW = new Date(2026, 11, 21, 12).getTime()
const HOUR = 60 * 60 * 1000
const RETRY_DELAY_MS = 5 * 60 * 1000
const ACCOUNT = "cn:u1"

const mkAuth = (id: string, over: Partial<SiteAuth> = {}): SiteAuth => ({
  id, accessToken: "tok", refreshToken: "r", expiresAt: 0, refreshExpiresAt: 0,
  uid: id, enterpriseId: null, realmDomain: "", endpoint: "https://x", usageHost: "https://x",
  ...over,
})

const ACCOUNTS: AccountRef[] = [{ site: "cn", auth: mkAuth(ACCOUNT) }]

const status = (over: Partial<TravelStatusInfo>): TravelStatusInfo => ({
  state: "idle", recordId: 0, dailyLimitReached: false, rewardCredit: 0,
  departAt: 0, arriveAt: 0, serverNow: 0, durationHours: 2,
  ...over,
})

interface Scheduled {
  fn: () => void
  ms: number
  handle: { id: number }
  cleared: boolean
}

function harness(opts: {
  accountStatus: () => TravelStatusInfo
  claim?: (auth: SiteAuth, recordId: number) => Promise<{ credit: number }>
} = { accountStatus: () => status({}) }) {
  const scheduled: Scheduled[] = []
  const logs: string[] = []
  const departed: Array<{ id: string; locationId: number }> = []
  const claimed: Array<{ id: string; recordId: number }> = []
  let changes = 0
  let statusFn: () => TravelStatusInfo = opts.accountStatus

  const timer = {
    setTimeout: (fn: () => void, ms: number) => {
      const handle = { id: scheduled.length }
      scheduled.push({ fn, ms, handle, cleared: false })
      return handle
    },
    clearTimeout: (id: unknown) => {
      const entry = scheduled.find((s) => s.handle === id)
      if (entry) entry.cleared = true
    },
  }

  const fetchers = {
    buddyInfo: async (_auth: SiteAuth): Promise<BuddyInfoResult> => ({ hasBuddy: true, buddyName: "摸鱼喵" }),
    travelStatus: async (_auth: SiteAuth): Promise<TravelStatusInfo> => statusFn(),
    depart: async (auth: SiteAuth, locationId: number): Promise<void> => {
      departed.push({ id: auth.id, locationId })
    },
    claim: opts.claim ?? (async (auth: SiteAuth, recordId: number) => {
      claimed.push({ id: auth.id, recordId })
      return { credit: 8 }
    }),
  }

  const deps: TravelWiringDeps = {
    accounts: () => ACCOUNTS,
    fresh: async (_site: Site, accountId: string) => mkAuth(accountId),
    log: (m: string) => { logs.push(m) },
    onChange: () => { changes += 1 },
    now: () => NOW,
    timer,
    ...fetchers,
  }
  const wiring = createTravelWiring(deps)

  /** Fire the newest live timer, mimicking the event loop when it comes due. */
  const fireNewest = async () => {
    const entry = [...scheduled].reverse().find((s) => !s.cleared)
    if (!entry) throw new Error("no live timer")
    entry.cleared = true
    entry.fn()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  }

  return {
    wiring, scheduled, logs, departed, claimed, fireNewest,
    changes: () => changes,
    setStatus: (fn: () => TravelStatusInfo) => { statusFn = fn },
  }
}

describe("createTravelWiring", () => {
  let tempDir: string
  let previousXdg: string | undefined

  beforeEach(() => {
    previousXdg = process.env.XDG_CONFIG_HOME
    tempDir = mkdtempSync(join(tmpdir(), "codebuddy-quota-wiring-"))
    process.env.XDG_CONFIG_HOME = tempDir
  })

  afterEach(() => {
    if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = previousXdg
    rmSync(tempDir, { recursive: true, force: true })
  })

  it("run() on an idle account departs and schedules one timer at arriveAt - serverNow", async () => {
    const h = harness({ accountStatus: () => status({ arriveAt: NOW + 2 * HOUR, serverNow: NOW }) })
    await h.wiring.run()

    expect(h.departed).toEqual([{ id: ACCOUNT, locationId: 1 }])
    expect(h.scheduled.length).toBe(1)
    expect(h.scheduled[0].ms).toBe(2 * HOUR)
  })

  it("run() on an arrived account claims and schedules no timer", async () => {
    const h = harness({ accountStatus: () => status({ state: "arrived", recordId: 42 }) })
    await h.wiring.run()

    expect(h.claimed).toEqual([{ id: ACCOUNT, recordId: 42 }])
    expect(h.departed).toEqual([])
    expect(h.scheduled.length).toBe(0)
  })

  it("claimOnce on arrived claims and fires onChange (driven through the timer)", async () => {
    const h = harness({ accountStatus: () => status({ arriveAt: NOW + 2 * HOUR, serverNow: NOW }) })
    await h.wiring.run()
    expect(h.scheduled.length).toBe(1)

    h.setStatus(() => status({ state: "arrived", recordId: 77 }))
    await h.fireNewest()

    expect(h.claimed).toEqual([{ id: ACCOUNT, recordId: 77 }])
    expect(h.changes()).toBeGreaterThanOrEqual(1)
  })

  it("claimOnce on traveling returns 'retry' and re-arms a short retry timer", async () => {
    const h = harness({ accountStatus: () => status({ arriveAt: NOW + HOUR, serverNow: NOW }) })
    await h.wiring.run()
    expect(h.scheduled.length).toBe(1)

    h.setStatus(() => status({ state: "traveling", arriveAt: NOW + HOUR, serverNow: NOW }))
    await h.fireNewest()

    // 'retry' makes the scheduler arm RETRY_DELAY_MS instead of claiming.
    expect(h.scheduled.length).toBe(2)
    expect(h.scheduled[1].ms).toBe(RETRY_DELAY_MS)
    expect(h.claimed).toEqual([])
  })

  it("claimOnce on arrived with recordId <= 0 returns 'done' without claiming", async () => {
    const h = harness({ accountStatus: () => status({ arriveAt: NOW + HOUR, serverNow: NOW }) })
    await h.wiring.run()
    expect(h.scheduled.length).toBe(1)

    h.setStatus(() => status({ state: "arrived", recordId: 0 }))
    await h.fireNewest()

    expect(h.claimed).toEqual([])
    expect(h.scheduled.length).toBe(1)
    expect(h.scheduled.every((s) => s.cleared)).toBe(true)
  })

  it("fresh departure posts status before arming the arrival timer", async () => {
    let statusCalls = 0
    const h = harness({
      accountStatus: () => {
        statusCalls += 1
        return statusCalls === 1
          ? status({ state: "idle", arriveAt: 0, serverNow: 0, durationHours: 2 })
          : status({ state: "traveling", arriveAt: NOW + 2 * HOUR, serverNow: NOW, durationHours: 2 })
      },
    })
    await h.wiring.run()

    expect(h.departed).toEqual([{ id: ACCOUNT, locationId: 1 }])
    expect(statusCalls).toBe(2)
    expect(h.scheduled.length).toBe(1)
    expect(h.scheduled[0].ms).toBe(2 * HOUR)

    h.setStatus(() => status({ state: "arrived", recordId: 91 }))
    await h.fireNewest()
    expect(h.claimed).toEqual([{ id: ACCOUNT, recordId: 91 }])
  })

  it("fresh departure arms the timer via durationHours when arrive_at is missing", async () => {
    let statusCalls = 0
    const h = harness({
      accountStatus: () => {
        statusCalls += 1
        return statusCalls === 1
          ? status({ state: "idle", arriveAt: 0, serverNow: 0, durationHours: 0 })
          : status({ state: "traveling", arriveAt: 0, serverNow: NOW, durationHours: 3 })
      },
    })
    await h.wiring.run()

    expect(statusCalls).toBe(2)
    expect(h.scheduled.length).toBe(1)
    expect(h.scheduled[0].ms).toBe(3 * HOUR)
  })

  it("claimOnce on idle returns 'done' (no claim, no re-schedule)", async () => {
    const h = harness({ accountStatus: () => status({ arriveAt: NOW + HOUR, serverNow: NOW }) })
    await h.wiring.run()
    expect(h.scheduled.length).toBe(1)

    h.setStatus(() => status({ state: "idle" }))
    await h.fireNewest()

    expect(h.claimed).toEqual([])
    expect(h.scheduled.length).toBe(1)
    expect(h.scheduled.every((s) => s.cleared)).toBe(true)
  })

  it("claimOnce rethrows so the scheduler logs and drops the timer", async () => {
    const h = harness({ accountStatus: () => status({ arriveAt: NOW + HOUR, serverNow: NOW }) })
    await h.wiring.run()
    expect(h.scheduled.length).toBe(1)

    h.setStatus(() => { throw new Error("status exploded") })
    await h.fireNewest()

    expect(h.logs.some((l) => l.includes(ACCOUNT) && l.includes("status exploded"))).toBe(true)
    expect(h.scheduled.length).toBe(1)
    expect(h.claimed).toEqual([])
  })

  it("cancel() clears all pending timers", async () => {
    const h = harness({ accountStatus: () => status({ arriveAt: NOW + 2 * HOUR, serverNow: NOW }) })
    await h.wiring.run()
    expect(h.scheduled.length).toBe(1)

    h.wiring.cancel()
    expect(h.scheduled.every((s) => s.cleared)).toBe(true)
  })
})
