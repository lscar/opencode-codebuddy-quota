import { describe, expect, it } from "bun:test"
import { toCheckinState, toWireReading } from "../../src/server/wire"
import type { CheckinReading } from "../../src/server/checkin-source"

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
