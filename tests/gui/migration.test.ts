// Tests for the migrated Psychoscript GUI (contract 1.22): pure helpers in
// gui/dialog-helpers.js and gui/settings-logic.js, the shared store, and a
// smoke check that the plugin registers its dialog, settings page and slot
// with the host's own shapes.
import { describe, expect, it } from "bun:test"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
// These modules live in the repo root gui/ and are plain CommonJS.
const helpers = require("../../gui/dialog-helpers.js") as Record<string, any>
const settingsLogic = require("../../gui/settings-logic.js") as Record<string, any>
const storeModule = require("../../gui/store.js") as Record<string, any>

describe("gui/dialog-helpers.js", () => {
  it("normalizes a quota payload and computes usedPct/timePct/diff", () => {
    const now = new Date(2026, 0, 1, 12, 0, 0).getTime()
    const q = helpers.normalizeQuota({
      ok: true, site: "cn",
      total: 200, used: 50, remaining: 150,
      cycleStart: "2026-01-01 00:00:00", resetAt: "2026-01-03 00:00:00",
      fetchedAt: "2026-01-01 12:00:00",
      sites: [{ site: "cn", available: true, accounts: [{ id: "cn:u1", label: "alice" }], activeId: "cn:u1" }],
      rateLimits: [], checkin: null,
    }, { now })
    expect(q.status).toBe("ok")
    expect(q.usedPct).toBe(25)
    expect(q.timePct).toBe(25)
    expect(q.diff).toBe(0)
    expect(q.sites[0].accounts[0].label).toBe("alice")
  })

  it("keeps the previous reading as stale when the payload says ok:false", () => {
    const fallback = { ...helpers.idleQuota("cn", null), remaining: 100, total: 200 }
    const q = helpers.normalizeQuota({ ok: false, site: "cn", error: "network down" }, { fallback })
    expect(q.status).toBe("stale")
    expect(q.remaining).toBe(100)
    expect(q.error).toBe("network down")
  })

  it("turns a missing reading into an error shell", () => {
    const q = helpers.normalizeQuota({ ok: true, site: "intl", total: 0, used: 0, remaining: 0 }, {})
    expect(q.status).toBe("error")
    expect(q.site).toBe("intl")
  })

  it("formats credits and percentages with the old copy", () => {
    expect(helpers.fmtCredits(12.5)).toBe("12.50")
    expect(helpers.fmtCredits(null)).toBe("—")
    expect(helpers.fmtPct(12.345)).toBe("12.35%")
    expect(helpers.signedPp(0)).toBe("0.00 pp")
    expect(helpers.signedPp(-1.5)).toBe("-1.50 pp")
    expect(helpers.signedPp(2.25)).toBe("+2.25 pp")
  })

  it("computes the pace label, hint and copy from diff", () => {
    expect(helpers.paceLabel({ diff: 10, timePct: 40 })).toBe("normal")
    expect(helpers.paceLabel({ diff: 0, timePct: 40 })).toBe("ahead")
    expect(helpers.paceLabel({ diff: -2, timePct: 40 })).toBe("fast")
    expect(helpers.paceLabel({ diff: -6, timePct: 40 })).toBe("over")
    expect(helpers.paceLabel({ diff: null, timePct: null })).toBe("unknown")
    expect(helpers.paceLabel({ diff: -10, timePct: 1 })).toBe("normal")
    expect(helpers.paceHint(0)).toBe(" · 慢于时间 0.00 pp")
    // signedPp keeps the sign, so the magnitude gets a "+" even for overrun.
    expect(helpers.paceHint(-2.5)).toBe(" · 快于时间 +2.50 pp")
    const over = helpers.paceCopy({ diff: -6, timePct: 40 })
    expect(over.tone).toBe("over")
    expect(over.headline).toContain("超支")
    expect(over.body).toContain("快于时间流逝")
    const normal = helpers.paceCopy({ diff: 10, timePct: 40 })
    expect(normal.tone).toBe("normal")
    expect(normal.body).toContain("慢于时间流逝")
  })

  it("picks the selected site's own snapshot and a loading shell otherwise", () => {
    const cn = { ...helpers.idleQuota("cn", null), remaining: 10, total: 200, sites: [{ site: "cn", available: true, accounts: [], activeId: null }] }
    const showing = cn
    expect(helpers.viewForSite(showing, {}, "cn")).toBe(showing)
    const shell = helpers.viewForSite(showing, {}, "intl")
    expect(shell.site).toBe("intl")
    expect(shell.remaining).toBeNull()
    expect(shell.status).toBe("ok")
    const snap = { ...cn, site: "intl", remaining: 99 }
    expect(helpers.viewForSite(showing, { intl: snap }, "intl")).toBe(snap)
  })

  it("separates loading, error, and not-logged-in states", () => {
    const sites = [{ site: "cn", available: false, accounts: [], activeId: null }, { site: "intl", available: true, accounts: [], activeId: null }]
    const shell = { ...helpers.idleQuota("cn", null), status: "ok", sites }
    expect(helpers.isLoading(shell, { hasSnapshot: false, pending: false })).toBe(true)
    expect(helpers.isLoading(shell, { hasSnapshot: true, pending: false })).toBe(false)
    expect(helpers.isLoading({ ...shell, status: "error" }, { hasSnapshot: false, pending: true })).toBe(false)
    expect(helpers.isErrorState({ ...shell, status: "error", site: "cn" }, sites)).toBe(false)
    expect(helpers.isErrorState({ ...shell, status: "error", site: "intl" }, sites)).toBe(true)
    expect(helpers.siteUnavailable(sites, "cn")).toBe(true)
    expect(helpers.siteUnavailable(sites, "intl")).toBe(false)
  })

  it("maps CodeBuddy providers to sites", () => {
    expect(helpers.siteOfProvider("codebuddy-cn")).toBe("cn")
    expect(helpers.siteOfProvider("codebuddy-intl")).toBe("intl")
    expect(helpers.siteOfProvider("codebuddy")).toBe("cn")
    expect(helpers.siteOfProvider("openai")).toBeUndefined()
  })

  it("filters and sorts active rate limits, per model and site", () => {
    const rl = (model: string, unlockAt: number | null, site: "cn" | "intl" = "intl", accountId = "acct") => ({
      site, accountId, model, message: `${model} limited`, unlockAt,
    })
    const { current, others } = helpers.activeRateLimits([rl("a", 1000), rl("b", 2000)], 0, "a", "intl")
    expect(current?.model).toBe("a")
    expect(others.map((x: any) => x.model)).toEqual(["b"])
    const filtered = helpers.activeRateLimits([rl("expired", 500), rl("unknown", null)], 1000, "nobody", "intl")
    expect(filtered.current).toBeUndefined()
    expect(filtered.others.map((x: any) => x.model)).toEqual(["unknown"])
    const sorted = helpers.activeRateLimits([rl("late", 3000), rl("unknown", null), rl("soon", 1000)], 0, "nobody", "intl")
    expect(sorted.others.map((x: any) => x.model)).toEqual(["soon", "late", "unknown"])
    const crossSite = helpers.activeRateLimits([rl("gpt-5.4", 1000, "cn"), rl("gpt-5.4", 2000, "intl")], 0, "gpt-5.4", "intl")
    expect(crossSite.current?.site).toBe("intl")
    expect(crossSite.others.map((x: any) => x.site)).toEqual(["cn"])
    expect(helpers.limitTitle({ model: "m" }, true)).toContain("当前模型限流中")
    expect(helpers.limitTitle({ model: "m" }, false)).toContain("该账号有限流")
  })

  it("renders the countdown and check-in copy", () => {
    // 2026-01-01 12:00 Beijing == 04:00 UTC. Use an absolute instant so the
    // expectation holds under the test runner's UTC timezone.
    const now = Date.parse("2026-01-01T04:00:00Z")
    expect(helpers.countdown(now + 125_000, now)).toBe("约 2 分 5 秒后解除（12:02 解除）")
    expect(helpers.countdown(null, now)).toBe("解除时间未知，请稍后重试（成功请求后自动消失）")
    expect(helpers.checkinLabel({ site: "cn", active: true, checkedInToday: false, pending: false, credit: null, stale: false, error: null }))
      .toEqual({ text: "今日签到 · 未领取", canClaim: true })
    expect(helpers.checkinLabel({ site: "cn", active: true, checkedInToday: true, pending: false, credit: 5, stale: false, error: null }))
      .toEqual({ text: "今日签到 · 已领取 +5 积分", canClaim: false })
    expect(helpers.checkinLabel({ site: "cn", active: true, checkedInToday: true, pending: false, credit: null, stale: false, error: null }))
      .toEqual({ text: "今日签到 · 已签到", canClaim: false })
    expect(helpers.checkinLabel({ site: "intl", active: false, checkedInToday: false, pending: false, credit: null, stale: false, error: null })).toBeNull()
    expect(helpers.checkinLabel({ site: "cn", active: true, checkedInToday: false, pending: false, credit: null, stale: false, error: "x" })).toBeNull()
  })

  it("formats the countdown's unlock time in UTC+8 regardless of runtime timezone", () => {
    // 2026-12-22 08:35:30 UTC == 16:35:30 UTC+8. The GUI must show 16:35 even
    // when the host process runs in UTC (Rune Psychoscript runtime). The helper
    // uses UTC getters plus a fixed offset, so its output never depends on TZ.
    const unlock = Date.parse("2026-12-22T08:35:30Z")
    const now = Date.parse("2026-12-22T08:34:00Z")
    expect(helpers.countdown(unlock, now)).toBe("约 1 分 30 秒后解除（16:35 解除）")
  })

  it("reports freshness per status", () => {
    expect(helpers.freshness({ status: "ok" })).toEqual({ text: "实时", color: "#3ddc97" })
    expect(helpers.freshness({ status: "cached", ageSeconds: 12 })).toEqual({ text: "缓存（12 秒前）", color: "#ffb84d" })
    expect(helpers.freshness({ status: "stale" })).toEqual({ text: "过期", color: "#ff7a7a" })
    expect(helpers.freshness({ status: "error" })).toEqual({ text: "不可用", color: "#ff7a7a" })
  })

  describe("travel helpers", () => {
    const validTravel = () => ({
      site: "cn",
      active: true,
      state: "idle",
      canDepart: true,
      canClaim: false,
      rewardCredit: 5,
      arriveAt: null,
      fetchedAt: "2026-12-22T07:00:00Z",
      stale: false,
      error: null,
    })

    it("readTravel validates every field strictly and returns a normalized copy", () => {
      const raw = { ...validTravel(), extra: "ignored" }
      expect(helpers.readTravel(raw)).toEqual(validTravel())
      expect(helpers.readTravel(raw)).not.toBe(raw)
      expect(helpers.readTravel(null)).toBeNull()
      expect(helpers.readTravel(undefined)).toBeNull()
      expect(helpers.readTravel("x")).toBeNull()
      // Each field is required with the right type.
      for (const key of Object.keys(validTravel())) {
        const missing: Record<string, unknown> = { ...validTravel() }
        delete missing[key]
        expect(helpers.readTravel(missing)).toBeNull()
      }
      expect(helpers.readTravel({ ...validTravel(), site: "us" })).toBeNull()
      expect(helpers.readTravel({ ...validTravel(), active: 1 })).toBeNull()
      expect(helpers.readTravel({ ...validTravel(), state: "claimed" })).toBeNull()
      expect(helpers.readTravel({ ...validTravel(), canDepart: "yes" })).toBeNull()
      expect(helpers.readTravel({ ...validTravel(), canClaim: null })).toBeNull()
      expect(helpers.readTravel({ ...validTravel(), rewardCredit: "5" })).toBeNull()
      expect(helpers.readTravel({ ...validTravel(), rewardCredit: Number.NaN })).toBeNull()
      expect(helpers.readTravel({ ...validTravel(), arriveAt: "2026-12-22" })).toBeNull()
      expect(helpers.readTravel({ ...validTravel(), arriveAt: Number.POSITIVE_INFINITY })).toBeNull()
      expect(helpers.readTravel({ ...validTravel(), fetchedAt: 123 })).toBeNull()
      expect(helpers.readTravel({ ...validTravel(), stale: 0 })).toBeNull()
      expect(helpers.readTravel({ ...validTravel(), error: 5 })).toBeNull()
      // Valid nullable values pass through.
      expect(helpers.readTravel({ ...validTravel(), arriveAt: 1000, error: "boom", stale: true }))
        .toEqual({ ...validTravel(), arriveAt: 1000, error: "boom", stale: true })
      expect(helpers.readTravel({ ...validTravel(), fetchedAt: null, state: "traveling" })?.fetchedAt).toBeNull()
    })

    it("travelLabel renders the five states with exact copy and button flags", () => {
      expect(helpers.travelLabel({ ...validTravel(), state: "idle", canDepart: true, canClaim: false }))
        .toEqual({ text: "今日猫猫旅行 · 未派出", canDepart: true, canClaim: false })
      const arriveAt = Date.parse("2026-12-22T07:12:00Z")
      expect(helpers.travelLabel({ ...validTravel(), state: "traveling", canDepart: false, canClaim: false, arriveAt }))
        .toEqual({ text: "今日猫猫旅行 · 旅行中，约 15:12 到达", canDepart: false, canClaim: false })
      // Missing arrival time degrades to "--" instead of crashing.
      expect(helpers.travelLabel({ ...validTravel(), state: "traveling", canDepart: false, canClaim: false, arriveAt: null }))
        .toEqual({ text: "今日猫猫旅行 · 旅行中，约 -- 到达", canDepart: false, canClaim: false })
      expect(helpers.travelLabel({ ...validTravel(), state: "arrived", canDepart: false, canClaim: true, rewardCredit: 8 }))
        .toEqual({ text: "今日猫猫旅行 · 已到达，待领取 +8 积分", canDepart: false, canClaim: true })
      expect(helpers.travelLabel({ ...validTravel(), state: "done", canDepart: false, canClaim: false }))
        .toEqual({ text: "今日猫猫旅行 · 已领取", canDepart: false, canClaim: false })
      // Hiding guards: missing/undefined, inactive, or errored state.
      expect(helpers.travelLabel(null)).toBeNull()
      expect(helpers.travelLabel(undefined)).toBeNull()
      expect(helpers.travelLabel({ ...validTravel(), active: false })).toBeNull()
      expect(helpers.travelLabel({ ...validTravel(), error: "boom" })).toBeNull()
      expect(helpers.travelLabel({ ...validTravel(), state: "done", error: "boom" })).toBeNull()
    })

    it("arrivalHHMM formats epoch ms as UTC+8 HH:MM", () => {
      expect(helpers.arrivalHHMM(Date.parse("2026-12-22T07:12:00Z"))).toBe("15:12")
      expect(helpers.arrivalHHMM(Date.parse("2026-12-22T16:05:00Z"))).toBe("00:05")
      expect(helpers.arrivalHHMM(Date.parse("2026-12-22T00:00:00Z"))).toBe("08:00")
      expect(helpers.arrivalHHMM(null)).toBe("--")
      expect(helpers.arrivalHHMM(undefined)).toBe("--")
      expect(helpers.arrivalHHMM(Number.NaN)).toBe("--")
    })

    it("travelKey changes with state, buttons and time, and is empty for nullish input", () => {
      expect(helpers.travelKey(null)).toBe("")
      expect(helpers.travelKey(undefined)).toBe("")
      const base = { ...validTravel(), state: "traveling", canDepart: false, canClaim: false, arriveAt: 1000 }
      const k = helpers.travelKey(base)
      expect(typeof k).toBe("string")
      expect(k.length).toBeGreaterThan(0)
      expect(helpers.travelKey({ ...base })).toBe(k)
      expect(helpers.travelKey({ ...base, state: "arrived" })).not.toBe(k)
      expect(helpers.travelKey({ ...base, canDepart: true })).not.toBe(k)
      expect(helpers.travelKey({ ...base, canClaim: true })).not.toBe(k)
      expect(helpers.travelKey({ ...base, arriveAt: 2000 })).not.toBe(k)
      expect(helpers.travelKey({ ...base, rewardCredit: 6 })).not.toBe(k)
      expect(helpers.travelKey({ ...base, stale: true })).not.toBe(k)
      expect(helpers.travelKey({ ...base, fetchedAt: "2026-12-22T08:00:00Z" })).not.toBe(k)
      expect(helpers.travelKey({ ...base, site: "intl" })).not.toBe(k)
      expect(helpers.travelKey({ ...base, active: false })).not.toBe(k)
      expect(helpers.travelKey({ ...base, error: "x" })).not.toBe(k)
    })

    it("normalizeQuota carries travel through ok and stale paths and shells default it to null", () => {
      const travel = { ...validTravel(), state: "arrived", canDepart: false, canClaim: true, rewardCredit: 3, arriveAt: 5000 }
      const q = helpers.normalizeQuota({
        ok: true, site: "cn", total: 200, used: 50, remaining: 150,
        cycleStart: "2026-01-01 00:00:00", resetAt: "2026-01-03 00:00:00",
        fetchedAt: "2026-01-01 12:00:00", sites: [], rateLimits: [], checkin: null, travel,
      }, { now: Date.parse("2026-01-01T12:00:00Z") })
      expect(q.status).toBe("ok")
      expect(q.travel).toEqual(travel)
      // Stale fallback keeps the travel state from the payload.
      const staleTravel = { ...validTravel(), state: "done" }
      const stale = helpers.normalizeQuota({ ok: false, site: "cn", error: "network down", travel: staleTravel }, { fallback: q })
      expect(stale.status).toBe("stale")
      expect(stale.travel).toEqual(staleTravel)
      // Malformed travel degrades to null instead of crashing the dialog.
      const bad = helpers.normalizeQuota({
        ok: true, site: "cn", total: 200, used: 50, remaining: 150,
        cycleStart: "2026-01-01 00:00:00", resetAt: "2026-01-03 00:00:00",
        fetchedAt: "2026-01-01 12:00:00", sites: [], rateLimits: [], checkin: null, travel: { state: "bogus" },
      }, { now: Date.parse("2026-01-01T12:00:00Z") })
      expect(bad.travel).toBeNull()
      // Every fabricated shell carries travel:null.
      expect(helpers.idleQuota("cn", null).travel).toBeNull()
      const unusable = helpers.normalizeQuota(null, {})
      expect(unusable.status).toBe("error")
      expect(unusable.travel).toBeNull()
      const shell = helpers.viewForSite({ ...helpers.idleQuota("cn", null), travel }, {}, "intl")
      expect(shell.site).toBe("intl")
      expect(shell.travel).toBeNull()
    })
  })
})

describe("gui/settings-logic.js", () => {
  it("maps known server errors to Chinese and falls back otherwise", () => {
    expect(settingsLogic.toChineseError("active account cannot be removed", "x")).toContain("当前账号不可删除")
    expect(settingsLogic.toChineseError("could not write the config", "x")).toBe("写入配置失败")
    expect(settingsLogic.toChineseError("something else", "兜底")).toBe("兜底")
    expect(settingsLogic.toChineseError(null, "兜底")).toBe("兜底")
  })

  it("applies setConfig results: requested values on success, disk snapshot on failure", () => {
    expect(settingsLogic.applyWriteResult({ refreshMinutes: 10, overwrite: false }, { ok: true, refreshMinutes: 20 }, { refreshMinutes: 20 }))
      .toEqual({ refreshMinutes: 20, overwrite: false })
    expect(settingsLogic.applyWriteResult({ refreshMinutes: 10, overwrite: true }, { ok: false, refreshMinutes: 10, overwrite_config: false }, { overwrite_config: true }))
      .toEqual({ refreshMinutes: 10, overwrite: false })
    expect(settingsLogic.applyWriteResult({ refreshMinutes: 10, overwrite: false }, { ok: true, refreshMinutes: 15, overwrite_config: true }, { refreshMinutes: 15 }))
      .toEqual({ refreshMinutes: 15, overwrite: true })
  })

  it("offers account actions per active state", () => {
    expect(settingsLogic.accountActionOptions(true).map((o: any) => o.value)).toEqual(["rename", "clear", "remove-disabled"])
    expect(settingsLogic.accountActionOptions(false).map((o: any) => o.value)).toEqual(["rename", "clear", "set-default", "remove"])
    // A non-default account can be made the default; the default account cannot.
    expect(settingsLogic.accountActionOptions(false)).toContainEqual({ title: "设为默认使用账号", value: "set-default" })
    expect(settingsLogic.accountActionOptions(true).some((o: any) => o.value === "set-default")).toBe(false)
  })

  it("offers interval choices and parses valid values", () => {
    expect(settingsLogic.intervalOptions()).toEqual(["5", "10", "15", "20", "30"].map((v: string) => ({ value: v, label: `${v} 分钟` })))
    expect(settingsLogic.parseInterval("15")).toBe(15)
    expect(settingsLogic.parseInterval("0")).toBeNull()
    expect(settingsLogic.parseInterval("31")).toBeNull()
    expect(settingsLogic.parseInterval("1.5")).toBeNull()
    expect(settingsLogic.parseInterval(undefined)).toBeNull()
  })

  it("filters accounts by site and summarizes them", () => {
    const sites = [
      { site: "cn", accounts: [{ id: "cn:u1", label: "alice" }, { id: "cn:u2", label: "bob" }], activeId: "cn:u1" },
      { site: "intl", accounts: [], activeId: null },
    ]
    expect(settingsLogic.accountsForSite(sites, "cn").map((a: any) => a.id)).toEqual(["cn:u1", "cn:u2"])
    expect(settingsLogic.accountsForSite(sites, "intl")).toEqual([])
    expect(settingsLogic.accountSummary(sites[0])).toBe("2 个账号 · alice（当前）、bob")
    expect(settingsLogic.accountSummary(sites[1])).toBe("未登录")
  })

  it("groups models by vendor display name with the unmapped group last", () => {
    const models = [
      { id: "b", provider: "deepseek", providerName: "DeepSeek", mapped: true },
      { id: "a", provider: "deepseek", providerName: "DeepSeek", mapped: true },
      { id: "g", provider: "openai", providerName: "OpenAI", mapped: true },
      { id: "z", provider: null, providerName: null, mapped: false },
    ]
    const groups = settingsLogic.groupModels(models)
    expect(groups.map((g: any) => g.name)).toEqual(["DeepSeek", "OpenAI", "未映射"])
    expect(groups[0].models.map((m: any) => m.id)).toEqual(["a", "b"])
    expect(groups[2].unmapped).toBe(true)
    expect(groups[2].models.map((m: any) => m.id)).toEqual(["z"])
  })

  it("serialises config writes and keeps going after a rejection", async () => {
    const q = settingsLogic.makeConfigQueue()
    const order: number[] = []
    const p1 = q(async () => { order.push(1); await Promise.resolve(); order.push(2) })
    const p2 = q(async () => { order.push(3) })
    await Promise.all([p1, p2])
    expect(order).toEqual([1, 2, 3])
    const q2 = settingsLogic.makeConfigQueue()
    const p3 = q2(async () => { throw new Error("boom") })
    await expect(p3).rejects.toThrow("boom")
    expect(await q2(async () => 7)).toBe(7)
  })
})

describe("gui/store.js", () => {
  it("serves per-site snapshots and lets the newest read win", async () => {
    const calls: string[] = []
    let resolveIntl: ((v: unknown) => void) | undefined
    const rpc = async (method: string, input: any) => {
      calls.push(`${method}:${input?.site || ""}`)
      if (method === "read" && input.site === "intl") {
        return new Promise((resolve) => { resolveIntl = resolve })
      }
      return { ok: true, site: "cn", total: 200, used: 50, remaining: 150, sites: [
        { site: "cn", available: true, accounts: [{ id: "cn:u1", label: "a" }], activeId: "cn:u1" },
        { site: "intl", available: true, accounts: [], activeId: null },
      ], rateLimits: [], checkin: null }
    }
    const store = storeModule.createQuotaStore({ rpc, refreshMinutes: { get: () => 10, set: () => {} } })
    await store.refresh({ site: "cn" })
    expect(store.read().remaining).toBe(150)
    expect(store.pendingSite()).toBeNull()
    const p = store.refresh({ site: "intl" })
    expect(store.pendingSite()).toBe("intl")
    resolveIntl!({ ok: true, site: "intl", total: 100, used: 10, remaining: 90, sites: [], rateLimits: [], checkin: null })
    await p
    expect(store.read().site).toBe("intl")
    expect(store.read().remaining).toBe(90)
    expect(store.snapshots().cn.remaining).toBe(150)
    expect(calls).toEqual(["read:cn", "read:intl"])
  })

  it("clears a site's snapshot when the account is switched", async () => {
    const rpc = async (method: string, input: any) => {
      if (method === "read") return { ok: true, site: input.site, total: 200, used: 50, remaining: 150, sites: [], rateLimits: [], checkin: null }
      return { ok: true, error: null }
    }
    const store = storeModule.createQuotaStore({ rpc, refreshMinutes: { get: () => 10, set: () => {} } })
    await store.refresh({ site: "cn" })
    expect(store.snapshots().cn.remaining).toBe(150)
    const r = await store.switchAccount("cn", "cn:u2")
    expect(r.ok).toBe(true)
    expect(store.read().site).toBe("cn")
    expect(store.read().remaining).toBe(150) // fresh read after the switch
  })

  it("keeps the previous reading as stale when a later read fails", async () => {
    let fail = false
    const rpc = async () => {
      if (fail) throw new Error("offline")
      return { ok: true, site: "cn", total: 200, used: 50, remaining: 150, sites: [], rateLimits: [], checkin: null }
    }
    const store = storeModule.createQuotaStore({ rpc, refreshMinutes: { get: () => 10, set: () => {} } })
    await store.refresh({ site: "cn" })
    fail = true
    await store.refresh({ site: "cn" })
    expect(store.read().status).toBe("stale")
    expect(store.read().remaining).toBe(150)
    expect(store.read().error).toBe("offline")
  })
})
