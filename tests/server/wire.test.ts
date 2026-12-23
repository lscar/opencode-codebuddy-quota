import { describe, expect, it } from "bun:test"
import { toCheckinState, toTravelState, toWireReading } from "../../src/server/wire"
import type { CheckinReading } from "../../src/server/checkin-source"
import type { TravelReading } from "../../src/server/wire"

describe("toWireReading", () => {
  const numbers = {
    remaining: 6000,
    used: 1000,
    total: 7000,
    cycleStart: "2026-10-28 00:00:00",
    cycleEnd: "2026-11-27 23:59:59",
    resetAt: "2026-11-28 00:00:00",
    fetchedAt: "2026-11-05T00:00:00.000Z",
  }

  const info = {
    site: "cn" as const,
    sites: [
      { site: "cn" as const, available: true, accounts: [{ id: "cn:u1", label: "u1" }], activeId: "cn:u1" },
      { site: "intl" as const, available: false, accounts: [], activeId: null },
    ],
  }

  it("reports a fresh upstream answer as ok and not cached", () => {
    const wire = toWireReading({ ...numbers, stale: false, error: null, cached: false, ageSeconds: 0 }, info)
    expect(wire.site).toBe("cn")
    expect(wire.sites).toEqual(info.sites)
    expect(wire.ok).toBe(true)
    expect(wire.stale).toBe(false)
    expect(wire.cached).toBe(false)
    expect(wire.ageSeconds).toBe(0)
    expect(wire.remaining).toBe(6000)
  })

  it("says so when the answer came from the cache rather than the upstream", () => {
    const wire = toWireReading({ ...numbers, stale: false, error: null, cached: true, ageSeconds: 12 }, info)
    expect(wire.ok).toBe(true)
    expect(wire.cached).toBe(true)
    expect(wire.ageSeconds).toBe(12)
  })

  it("keeps ok but flips stale when the refresh failed over an old reading", () => {
    const wire = toWireReading({
      ...numbers,
      stale: true,
      error: "upstream HTTP 500",
      cached: false,
      ageSeconds: 40,
    }, info)
    expect(wire.ok).toBe(true)
    expect(wire.stale).toBe(true)
    expect(wire.cached).toBe(false)
    expect(wire.remaining).toBe(6000)
    expect(wire.error).toBe("upstream HTTP 500")
  })

  it("reports ok:false with all numbers null when nothing was ever read", () => {
    const wire = toWireReading({
      remaining: null,
      used: null,
      total: null,
      cycleStart: null,
      cycleEnd: null,
      resetAt: null,
      fetchedAt: null,
      stale: true,
      error: "OPENCODE_CODEBUDDY_API_KEY is not set",
      cached: false,
      ageSeconds: null,
    }, info)
    expect(wire.ok).toBe(false)
    expect(wire.stale).toBe(true)
    expect(wire.cached).toBe(false)
    expect(wire.remaining).toBeNull()
    expect(wire.fetchedAt).toBeNull()
    expect(wire.error).toBe("OPENCODE_CODEBUDDY_API_KEY is not set")
  })
})

describe("toCheckinState", () => {
  const reading = (over: Partial<CheckinReading> = {}): CheckinReading => ({
    site: "cn", active: true, checkedInToday: false, credit: null,
    fetchedAt: "2026-12-07T00:00:00.000Z", stale: false, error: null, ...over,
  })

  it("flags pending only when the activity is open and today is unchecked", () => {
    expect(toCheckinState(reading(), false).pending).toBe(true)
  })

  it("is not pending when intl has no activity", () => {
    expect(toCheckinState(reading({ site: "intl", active: false }), false).pending).toBe(false)
  })

  it("is not pending when today's claim is already recorded", () => {
    expect(toCheckinState(reading(), true).pending).toBe(false)
  })

  it("is not pending when the status read failed", () => {
    expect(toCheckinState(reading({ error: "upstream HTTP 500" }), false).pending).toBe(false)
  })

  it("projects the remaining fields verbatim", () => {
    expect(toCheckinState(reading({ checkedInToday: true, credit: 150 }), false)).toEqual({
      site: "cn", active: true, checkedInToday: true, pending: false, credit: 150,
      fetchedAt: "2026-12-07T00:00:00.000Z", stale: false, error: null,
    })
  })
})

describe("toWireReading with check-in", () => {
  const numbers = {
    remaining: 6000, used: 1000, total: 7000,
    cycleStart: null, cycleEnd: null, resetAt: null,
    fetchedAt: "2026-12-07T00:00:00.000Z", stale: false, error: null, cached: false, ageSeconds: 0,
  }
  const info = { site: "cn" as const, sites: [] }

  it("defaults checkin to null", () => {
    expect(toWireReading({ ...numbers }, info).checkin).toBeNull()
  })

  it("passes a supplied checkin through", () => {
    const checkin = toCheckinState({
      site: "cn", active: true, checkedInToday: false, credit: null,
      fetchedAt: "2026-12-07T00:00:00.000Z", stale: false, error: null,
    }, false)
    expect(toWireReading({ ...numbers }, info, [], checkin).checkin).toEqual(checkin)
  })
})

describe("toTravelState", () => {
  const reading = (over: Partial<TravelReading> = {}): TravelReading => ({
    site: "cn", active: true, state: "idle", recordId: 0, rewardCredit: 0,
    arriveAt: 0, serverNow: 1_800_000_000_000, durationHours: 4,
    dailyLimitReached: false, fetchedAt: "2026-12-07T00:00:00.000Z",
    stale: false, error: null, ...over,
  })

  it("returns done with no buttons when claimedToday overrides an arrived server state", () => {
    const state = toTravelState(reading({ state: "arrived", recordId: 42, rewardCredit: 150 }), true)
    expect(state.state).toBe("done")
    expect(state.canDepart).toBe(false)
    expect(state.canClaim).toBe(false)
  })

  it("returns arrived with a claim button when the server arrived with a recordId", () => {
    const state = toTravelState(reading({ state: "arrived", recordId: 42, rewardCredit: 150 }), false)
    expect(state.state).toBe("arrived")
    expect(state.canClaim).toBe(true)
    expect(state.canDepart).toBe(false)
  })

  it("returns traveling with no buttons", () => {
    const state = toTravelState(reading({ state: "traveling", arriveAt: 1_800_000_100_000 }), false)
    expect(state.state).toBe("traveling")
    expect(state.canDepart).toBe(false)
    expect(state.canClaim).toBe(false)
  })

  it("returns done with no buttons when idle hit the daily limit", () => {
    const state = toTravelState(reading({ state: "idle", dailyLimitReached: true }), false)
    expect(state.state).toBe("done")
    expect(state.canDepart).toBe(false)
    expect(state.canClaim).toBe(false)
  })

  it("returns idle with a depart button when idle below the daily limit", () => {
    const state = toTravelState(reading({ state: "idle", dailyLimitReached: false }), false)
    expect(state.state).toBe("idle")
    expect(state.canDepart).toBe(true)
    expect(state.canClaim).toBe(false)
  })

  it("returns an inactive projection with zeroed fields for active:false", () => {
    const state = toTravelState(reading({
      active: false, state: "arrived", recordId: 42, rewardCredit: 150,
      arriveAt: 1_800_000_100_000, fetchedAt: "2026-12-07T00:00:00.000Z",
      stale: true, error: "oops",
    }), false)
    expect(state.active).toBe(false)
    expect(state.state).toBe("done")
    expect(state.canDepart).toBe(false)
    expect(state.canClaim).toBe(false)
    expect(state.rewardCredit).toBe(0)
    expect(state.arriveAt).toBeNull()
    expect(state.fetchedAt).toBeNull()
    expect(state.stale).toBe(false)
    expect(state.error).toBeNull()
  })

  it("projects arriveAt as a finite positive number and passes other fields verbatim", () => {
    const state = toTravelState(reading({
      state: "arrived", recordId: 42, rewardCredit: 150,
      arriveAt: 1_800_000_100_000, fetchedAt: "2026-12-07T00:00:00.000Z",
      stale: true, error: "stale upstream",
    }), false)
    expect(state.arriveAt).toBe(1_800_000_100_000)
    expect(state.rewardCredit).toBe(150)
    expect(state.site).toBe("cn")
    expect(state.fetchedAt).toBe("2026-12-07T00:00:00.000Z")
    expect(state.stale).toBe(true)
    expect(state.error).toBe("stale upstream")
  })

  it("nulls arriveAt when it is not a finite positive number", () => {
    expect(toTravelState(reading({ state: "traveling", arriveAt: 0 }), false).arriveAt).toBeNull()
    expect(toTravelState(reading({ state: "traveling", arriveAt: -5 }), false).arriveAt).toBeNull()
    expect(toTravelState(reading({ state: "traveling", arriveAt: Number.NaN }), false).arriveAt).toBeNull()
  })
})

describe("toWireReading with travel", () => {
  const numbers = {
    remaining: 6000, used: 1000, total: 7000,
    cycleStart: null, cycleEnd: null, resetAt: null,
    fetchedAt: "2026-12-07T00:00:00.000Z", stale: false, error: null, cached: false, ageSeconds: 0,
  }
  const info = { site: "cn" as const, sites: [] }

  it("defaults travel to null", () => {
    expect(toWireReading({ ...numbers }, info).travel).toBeNull()
  })

  it("passes a supplied travel through", () => {
    const travel = {
      site: "cn" as const, active: true, state: "idle" as const,
      canDepart: true, canClaim: false, rewardCredit: 0, arriveAt: null,
      fetchedAt: "2026-12-07T00:00:00.000Z", stale: false, error: null,
    }
    expect(toWireReading({ ...numbers }, info, [], null, travel).travel).toEqual(travel)
  })
})
