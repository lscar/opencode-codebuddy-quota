import { describe, expect, it } from "bun:test"
import type { SiteAuth } from "../../src/server/login"
import {
  claimTravel,
  departTravel,
  getBuddyInfo,
  getTravelStatus,
  isTravelBusinessReject,
} from "../../src/server/travel"

const auth = (over: Partial<SiteAuth> = {}): SiteAuth => ({
  id: "cn:u1", accessToken: "jwt", refreshToken: "r1",
  expiresAt: 0, refreshExpiresAt: 0, uid: "u1", enterpriseId: null,
  realmDomain: "copilot.tencent.com", endpoint: "https://copilot.tencent.com",
  usageHost: "https://www.codebuddy.cn", ...over,
})

const json = (body: unknown, status = 200) =>
  (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch

interface Captured {
  url: string
  method: string
  headers: Record<string, string>
  body: string | undefined
}

const capture = (response: unknown, status = 200): { fetchImpl: typeof fetch; seen: Captured[] } => {
  const seen: Captured[] = []
  const fetchImpl = (async (u: string | URL | Request, init?: RequestInit) => {
    seen.push({
      url: String(u),
      method: init?.method ?? "GET",
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === "string" ? init.body : undefined,
    })
    return new Response(JSON.stringify(response), { status })
  }) as unknown as typeof fetch
  return { fetchImpl, seen }
}

describe("getBuddyInfo", () => {
  it("gets buddy/info and maps buddy null to hasBuddy false", async () => {
    const { fetchImpl, seen } = capture({ code: 0, data: { buddy: null, poll_interval_seconds: 300 } })
    expect(await getBuddyInfo({ auth: auth(), fetchImpl })).toEqual({ hasBuddy: false, buddyName: null })
    expect(seen[0].url).toBe("https://copilot.tencent.com/activity/growth/buddy/info")
    expect(seen[0].method).toBe("GET")
    expect(seen[0].headers["authorization"]).toBe("Bearer jwt")
    expect(seen[0].headers["x-domain"]).toBe("copilot.tencent.com")
    expect(seen[0].headers["x-enterprise-id"]).toBeUndefined()
    expect(seen[0].headers["Content-Type"]).toBe("application/json")
    expect(seen[0].headers["Accept"]).toBe("application/json")
    expect(seen[0].body).toBeUndefined()
  })

  it("maps a buddy object to hasBuddy true with its name", async () => {
    const { fetchImpl } = capture({ code: 0, data: { buddy: { name: "摸鱼喵" } } })
    expect(await getBuddyInfo({ auth: auth(), fetchImpl })).toEqual({ hasBuddy: true, buddyName: "摸鱼喵" })
  })

  it("treats an empty, unnamed or missing buddy as no buddy", async () => {
    for (const body of [
      { code: 0, data: { buddy: {} } },
      { code: 0, data: {} },
      { code: 0 },
      { code: 0, data: { buddy: { name: "" } } },
    ]) {
      const { fetchImpl } = capture(body)
      expect(await getBuddyInfo({ auth: auth(), fetchImpl })).toEqual({ hasBuddy: false, buddyName: null })
    }
  })

  it("treats a buddy without a string name as no buddy", async () => {
    const { fetchImpl } = capture({ code: 0, data: { buddy: { name: 7 } } })
    expect(await getBuddyInfo({ auth: auth(), fetchImpl })).toEqual({ hasBuddy: false, buddyName: null })
  })
})

describe("getTravelStatus", () => {
  it("maps state/record_id/daily_limit_reached/arrive_at/server_now and converts epoch seconds to ms", async () => {
    const { fetchImpl, seen } = capture({
      code: 0,
      data: {
        state: "arrived", record_id: 7, daily_limit_reached: true, reward_credit: 8,
        depart_at: 1000, arrive_at: 2000, server_now: 1500, duration_hours: 2,
      },
    })
    expect(await getTravelStatus({ auth: auth(), fetchImpl })).toEqual({
      state: "arrived", recordId: 7, dailyLimitReached: true, rewardCredit: 8,
      departAt: 1_000_000, arriveAt: 2_000_000, serverNow: 1_500_000, durationHours: 2,
    })
    expect(seen[0].url).toBe("https://copilot.tencent.com/activity/growth/buddy/travel/status")
    expect(seen[0].method).toBe("GET")
    expect(seen[0].headers["authorization"]).toBe("Bearer jwt")
    expect(seen[0].body).toBeUndefined()
  })

  it("defaults missing or non-numeric fields to zero and empty state", async () => {
    const { fetchImpl } = capture({
      code: 0,
      data: { state: 5, record_id: "nope", reward_credit: null, arrive_at: "later", daily_limit_reached: "true" },
    })
    expect(await getTravelStatus({ auth: auth(), fetchImpl })).toEqual({
      state: "5", recordId: 0, dailyLimitReached: false, rewardCredit: 0,
      departAt: 0, arriveAt: 0, serverNow: 0, durationHours: 0,
    })
  })

  it("treats a missing data object as an all-zero idle status", async () => {
    const { fetchImpl } = capture({ code: 0 })
    expect(await getTravelStatus({ auth: auth(), fetchImpl })).toEqual({
      state: "", recordId: 0, dailyLimitReached: false, rewardCredit: 0,
      departAt: 0, arriveAt: 0, serverNow: 0, durationHours: 0,
    })
  })

  it("accepts numeric strings from the upstream", async () => {
    const { fetchImpl } = capture({ code: 0, data: { state: "idle", record_id: "7", arrive_at: "2000" } })
    const r = await getTravelStatus({ auth: auth(), fetchImpl })
    expect(r.recordId).toBe(7)
    expect(r.arriveAt).toBe(2_000_000)
  })
})

describe("departTravel", () => {
  it("posts location_id to travel/depart with 200 code 0 as success", async () => {
    const { fetchImpl, seen } = capture({ code: 0, data: {} })
    expect(await departTravel({ auth: auth(), locationId: 42, fetchImpl })).toBeUndefined()
    expect(seen[0].url).toBe("https://copilot.tencent.com/activity/growth/buddy/travel/depart")
    expect(seen[0].method).toBe("POST")
    expect(seen[0].headers["authorization"]).toBe("Bearer jwt")
    expect(seen[0].headers["Content-Type"]).toBe("application/json")
    expect(JSON.parse(seen[0].body ?? "")).toEqual({ location_id: 42 })
  })

  it("forwards the abort signal", async () => {
    const controller = new AbortController()
    let signal: AbortSignal | null | undefined
    const fetchImpl = (async (_u: string | URL | Request, init?: RequestInit) => {
      signal = init?.signal
      return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 })
    }) as unknown as typeof fetch
    await departTravel({ auth: auth(), locationId: 1, fetchImpl, signal: controller.signal })
    expect(signal).toBe(controller.signal)
  })
})

describe("claimTravel", () => {
  it("posts record_id to travel/claim and returns reward_credit", async () => {
    const { fetchImpl, seen } = capture({ code: 0, data: { reward_credit: 8 } })
    expect(await claimTravel({ auth: auth(), recordId: 7, fetchImpl })).toEqual({ credit: 8 })
    expect(seen[0].url).toBe("https://copilot.tencent.com/activity/growth/buddy/travel/claim")
    expect(seen[0].method).toBe("POST")
    expect(seen[0].headers["authorization"]).toBe("Bearer jwt")
    expect(JSON.parse(seen[0].body ?? "")).toEqual({ record_id: 7 })
  })

  it("returns zero credit when reward_credit is missing", async () => {
    const { fetchImpl } = capture({ code: 0, data: {} })
    expect(await claimTravel({ auth: auth(), recordId: 7, fetchImpl })).toEqual({ credit: 0 })
    const { fetchImpl: noData } = capture({ code: 0 })
    expect(await claimTravel({ auth: auth(), recordId: 7, fetchImpl: noData })).toEqual({ credit: 0 })
  })
})

describe("errors", () => {
  it("throws on non-zero code and non-2xx status", async () => {
    const cases: Array<[string, typeof fetch]> = [
      ["code", json({ code: 500, msg: "boom" })],
      ["http", json({}, 502)],
    ]
    for (const [, fetchImpl] of cases) {
      await expect(getBuddyInfo({ auth: auth(), fetchImpl })).rejects.toThrow()
    }
    await expect(getBuddyInfo({ auth: auth(), fetchImpl: json({ code: 500, msg: "boom" }) })).rejects.toThrow("upstream code 500: boom")
    await expect(getBuddyInfo({ auth: auth(), fetchImpl: json({}, 502) })).rejects.toThrow("upstream HTTP 502")
    await expect(getBuddyInfo({ auth: auth(), fetchImpl: json({}, 502) })).rejects.toThrow(/^upstream HTTP 502$/)
    await expect(getTravelStatus({ auth: auth(), fetchImpl: json({ code: 500, msg: "boom" }) })).rejects.toThrow("upstream code 500")
    await expect(getTravelStatus({ auth: auth(), fetchImpl: json({}, 502) })).rejects.toThrow("upstream HTTP 502")
    await expect(departTravel({ auth: auth(), locationId: 1, fetchImpl: json({ code: 500, msg: "boom" }) })).rejects.toThrow("upstream code 500")
    await expect(departTravel({ auth: auth(), locationId: 1, fetchImpl: json({}, 502) })).rejects.toThrow("upstream HTTP 502")
    await expect(claimTravel({ auth: auth(), recordId: 1, fetchImpl: json({ code: 500, msg: "boom" }) })).rejects.toThrow("upstream code 500")
    await expect(claimTravel({ auth: auth(), recordId: 1, fetchImpl: json({}, 502) })).rejects.toThrow("upstream HTTP 502")
  })

  it("appends the body msg to a non-2xx error when present", async () => {
    await expect(getBuddyInfo({ auth: auth(), fetchImpl: json({ code: 400, msg: "no unclaimed travel" }, 400) }))
      .rejects.toThrow("upstream HTTP 400: no unclaimed travel")
  })

  it("handles a non-JSON error body as a plain HTTP failure", async () => {
    const fetchImpl = (async () => new Response("<html>bad gateway</html>", { status: 502 })) as unknown as typeof fetch
    await expect(getBuddyInfo({ auth: auth(), fetchImpl })).rejects.toThrow("upstream HTTP 502")
  })

  it("treats a missing code as a failure", async () => {
    await expect(getBuddyInfo({ auth: auth(), fetchImpl: json({ data: {} }) })).rejects.toThrow("upstream code ?")
  })
})

describe("isTravelBusinessReject", () => {
  const errorOf = async (status: number, msg: string): Promise<unknown> => {
    try {
      await claimTravel({ auth: auth(), recordId: 1, fetchImpl: json({ code: status, msg }, status) })
    } catch (err) {
      return err
    }
    throw new Error("expected claimTravel to throw")
  }

  it("recognises business rejections (no unclaimed travel / location not available)", async () => {
    expect(isTravelBusinessReject(await errorOf(400, "no unclaimed travel"))).toBe(true)
    expect(isTravelBusinessReject(await errorOf(403, "location not available"))).toBe(true)
    expect(isTravelBusinessReject(await errorOf(400, "already departed"))).toBe(true)
    expect(isTravelBusinessReject(await errorOf(403, "insufficient credit"))).toBe(true)
    expect(isTravelBusinessReject(await errorOf(400, "No Unclaimed Travel"))).toBe(true)
  })

  it("rejects other statuses, other messages and foreign errors", async () => {
    expect(isTravelBusinessReject(await errorOf(400, "boom"))).toBe(false)
    expect(isTravelBusinessReject(await errorOf(500, "no unclaimed travel"))).toBe(false)
    expect(isTravelBusinessReject(await errorOf(401, "no unclaimed travel"))).toBe(false)
    expect(isTravelBusinessReject(new Error("no unclaimed travel"))).toBe(false)
    expect(isTravelBusinessReject("no unclaimed travel")).toBe(false)
    expect(isTravelBusinessReject(null)).toBe(false)
  })

  it("does not match a non-zero code returned with HTTP 200", async () => {
    const err = await getBuddyInfo({ auth: auth(), fetchImpl: json({ code: 400, msg: "no unclaimed travel" }) })
      .then(() => null, (e: unknown) => e)
    expect(isTravelBusinessReject(err)).toBe(false)
  })
})
