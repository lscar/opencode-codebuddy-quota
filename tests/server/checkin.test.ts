import { describe, expect, it } from "bun:test"
import { billingBase, claimCheckin, fetchCheckinStatus } from "../../src/server/checkin"
import type { SiteAuth } from "../../src/server/login"

const auth = (over: Partial<SiteAuth> = {}): SiteAuth => ({
  id: "cn:u1", accessToken: "jwt", refreshToken: "r1",
  expiresAt: 0, refreshExpiresAt: 0, uid: "u1", enterpriseId: "ent-1",
  realmDomain: "www.codebuddy.cn", endpoint: "https://copilot.tencent.com",
  usageHost: "https://www.codebuddy.cn", ...over,
})

const json = (body: unknown, status = 200) =>
  (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch

describe("billingBase", () => {
  it("uses the usage host for enterprise accounts and the endpoint otherwise", () => {
    expect(billingBase(auth())).toBe("https://www.codebuddy.cn")
    expect(billingBase(auth({ enterpriseId: null }))).toBe("https://copilot.tencent.com")
  })
})

describe("fetchCheckinStatus", () => {
  it("posts to checkin-activity-status with the billing header subset", async () => {
    let url = ""
    let headers: Record<string, string> = {}
    const fetchImpl = (async (u: string | URL | Request, init?: RequestInit) => {
      url = String(u)
      headers = (init?.headers ?? {}) as Record<string, string>
      return new Response(JSON.stringify({ code: 0, data: { active: true, today_checked_in: false } }), { status: 200 })
    }) as unknown as typeof fetch
    const r = await fetchCheckinStatus({ auth: auth(), fetchImpl })
    expect(url).toBe("https://www.codebuddy.cn/v2/billing/meter/checkin-activity-status")
    expect(headers["authorization"]).toBe("Bearer jwt")
    expect(headers["x-domain"]).toBe("copilot.tencent.com")
    expect(headers["x-user-id"]).toBe("u1")
    expect(headers["x-enterprise-id"]).toBe("ent-1")
    expect(r).toEqual({ active: true, checkedInToday: false, credit: null })
  })

  it("reports active:false for a site with no activity (the intl case)", async () => {
    const fetchImpl = json({ code: 0, data: { active: false, today_checked_in: false, activity_name: "", season: 0 } })
    expect((await fetchCheckinStatus({ auth: auth(), fetchImpl })).active).toBe(false)
  })

  it("throws on a non-zero code and on a non-2xx status", async () => {
    await expect(fetchCheckinStatus({ auth: auth(), fetchImpl: json({ code: 500, msg: "boom" }) })).rejects.toThrow("upstream code 500")
    await expect(fetchCheckinStatus({ auth: auth(), fetchImpl: json({}, 502) })).rejects.toThrow("upstream HTTP 502")
  })
})

describe("claimCheckin", () => {
  it("returns the credited amount on success", async () => {
    const fetchImpl = json({ code: 0, data: { credit: 150, today_checked_in: true } })
    expect(await claimCheckin({ auth: auth(), fetchImpl })).toEqual({ ok: true, alreadyCheckedIn: false, credit: 150 })
  })

  it("treats a zero credit that is already checked in as done", async () => {
    const fetchImpl = json({ code: 0, data: { credit: 0, today_checked_in: true } })
    expect(await claimCheckin({ auth: auth(), fetchImpl })).toEqual({ ok: true, alreadyCheckedIn: true, credit: 0 })
  })

  it("maps 10001 to unavailable instead of throwing", async () => {
    const fetchImpl = json({ code: 10001, msg: "签到活动未开启或已过期" }, 400)
    expect(await claimCheckin({ auth: auth(), fetchImpl })).toEqual({ ok: false, unavailable: true })
  })

  it("throws on any other failure", async () => {
    await expect(claimCheckin({ auth: auth(), fetchImpl: json({ code: 401, msg: "unauthorized" }, 401) })).rejects.toThrow()
  })
})
