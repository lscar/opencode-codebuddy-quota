import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { activeRateLimits, accountRow, checkinLabel, countdown, freshness, paceHint, pctInt, siteOfProvider, timeMarkerLeft } from "./dialog-helpers"
import type { CheckinState, RateLimitInfo } from "../shared"
import { normalizeQuota } from "./quota"
import { formatCredits, formatPct, paceColor } from "./pace"

const payload = {
  ok: true,
  remaining: 6245.56,
  used: 754.44,
  total: 7000,
  cycleStart: "2026-10-28 00:00:00",
  cycleEnd: "2026-11-27 23:59:59",
  resetAt: "2026-11-28 00:00:00",
  fetchedAt: "2026-11-04T08:28:41.892Z",
}

const q = (over: Record<string, unknown> = {}) => normalizeQuota({ ...payload, ...over }, { now: 0 })

describe("dialog display values", () => {
  it("shows the remaining share as a percent for the ring", () => {
    const v = q()
    expect(formatPct(v.usedPct === null ? null : 100 - v.usedPct)).toBe("89.22%")
  })

  it("formats the remaining credits to two decimals", () => {
    expect(formatCredits(q().remaining)).toBe("6245.56")
  })

  it("keeps the pace color stable between the capsule and the dialog", () => {
    expect(paceColor(q())).toBe("#4ade80")
  })

  it("reports null progress rather than NaN when the cycle is unknown", () => {
    const v = q({ cycleStart: null, cycleEnd: null })
    expect(v.timePct).toBeNull()
    expect(v.diff).toBeNull()
    expect(paceColor(v)).toBe("#8b90a0")
  })
})

describe("dialog site data", () => {
  const sites = [
    { site: "cn" as const, available: true, accounts: [{ id: "cn:u1", label: "u1" }], activeId: "cn:u1" },
    { site: "intl" as const, available: false, accounts: [], activeId: null },
  ]

  it("normalizeQuota passes through site and sites", () => {
    const v = normalizeQuota({ ...payload, site: "intl", sites }, { now: 0 })
    expect(v.site).toBe("intl")
    expect(v.sites).toEqual(sites)
  })

  it("defaults to cn with both sites unavailable when sites are missing", () => {
    const v = q()
    expect(v.site).toBe("cn")
    expect(v.sites.map((s) => s.site)).toEqual(["cn", "intl"])
    expect(v.sites.every((s) => !s.available)).toBe(true)
  })
})

describe("dialog display helpers", () => {
  it("pctInt rounds to an integer and clamps to 0..100", () => {
    expect(pctInt(48.12)).toBe("48%")
    expect(pctInt(128.57)).toBe("100%")
    expect(pctInt(-5)).toBe("0%")
    expect(pctInt(null)).toBe("—")
  })

  it("places the time marker at the elapsed share, growing from the left", () => {
    // The credit fill and the time marker share the same left-to-right axis.
    expect(timeMarkerLeft(30)).toBe(30)
    expect(timeMarkerLeft(80)).toBe(80)
    expect(timeMarkerLeft(null)).toBe(0)
  })

  it("paceHint uses diff sign for direction (ahead still means slower)", () => {
    expect(paceHint(13)).toContain("慢于")
    expect(paceHint(2)).toContain("慢于") // 'ahead' label must not read "快于"
    expect(paceHint(-3)).toContain("快于")
    expect(paceHint(null)).toBe("")
  })

  it("freshness reflects status", () => {
    expect(freshness(q()).text).toBe("实时")
    expect(freshness(q({ cached: true, ageSeconds: 12 })).text).toBe("缓存（12 秒前）")
    expect(freshness(q({ stale: true, error: "x" })).color).toBe("#ff7a7a")
  })
})

describe("checkinLabel and accountChoices", () => {
  const c = (over: Partial<CheckinState> = {}): CheckinState => ({
    site: "cn", active: true, checkedInToday: false, pending: true,
    credit: null, fetchedAt: null, stale: false, error: null, ...over,
  })

  it("offers a claim for an unchecked active day", () => {
    expect(checkinLabel(c())).toEqual({ text: "今日签到 · 未领取", canClaim: true })
  })

  it("shows the credited amount when already claimed", () => {
    expect(checkinLabel(c({ checkedInToday: true, credit: 150 }))).toEqual({
      text: "今日签到 · 已领取 +150 积分", canClaim: false,
    })
  })

  it("shows a plain done label when credit is unknown", () => {
    expect(checkinLabel(c({ checkedInToday: true, credit: null }))?.text).toBe("今日签到 · 已签到")
  })

  it("is null when the site has no activity (intl)", () => {
    expect(checkinLabel(c({ active: false }))).toBeNull()
  })

  it("is null when the status read failed", () => {
    expect(checkinLabel(c({ error: "upstream HTTP 500" }))).toBeNull()
  })

  it("offers an add entry so a second account can be added", () => {
    const one = { site: "cn" as const, available: true, activeId: "cn:u1", accounts: [{ id: "cn:u1", label: "u1" }] }
    const two = { ...one, accounts: [...one.accounts, { id: "cn:u2", label: "u2" }] }
    // A site with one account must still be able to gain another.
    expect(accountRow(one).canAdd).toBe(true)
    expect(accountRow(one).canSwitch).toBe(false)
    expect(accountRow(two).canSwitch).toBe(true)
    expect(accountRow(two).accounts.map((a) => a.id)).toEqual(["cn:u1", "cn:u2"])
  })
})

describe("adding a second account", () => {
  const tsx = readFileSync(join(import.meta.dir, "dialog.tsx"), "utf8")
  const settings = readFileSync(join(import.meta.dir, "settings.tsx"), "utf8")

  it("the dialog offers an add entry for the site's accounts", () => {
    expect(tsx).toContain("添加账号")
    expect(tsx).toContain("accountRow(")
  })

  it("the settings account section offers an add entry too", () => {
    expect(settings).toContain("添加账号")
  })

  it("the add entry opens the login flow for that site", () => {
    expect(tsx).toContain("login(site())")
  })

  it("site tags only select; a logged-out site is entered through the content-area login", () => {
    // Clicking a tag used to start the browser login directly, which is easy to
    // trigger when the user only wanted to look at the other site's balance.
    expect(tsx).toContain("onClick={() => select(info.site)}")
    expect(tsx).not.toContain("info.available ? select(info.site) : login(info.site)")
  })

  it("distinguishes a read failure from a missing login", () => {
    expect(tsx).toContain("isErrorState")
    expect(tsx).toContain("读取失败")
    expect(tsx).toContain("未登录")
    expect(tsx).toContain("重试")
  })

  it("shows the selected site's own snapshot, never the other site's numbers", () => {
    expect(tsx).toContain("snapshots")
    expect(tsx).toContain("view()")
    expect(tsx).toContain("正在读取")
  })

  it("renders clicking elements as real buttons", () => {
    expect(tsx).toContain("<button")
    expect(tsx).toContain('type="button"')
    expect(tsx).not.toContain("<div\n        class=\"cq-tag\"")
  })

  it("reports action failures instead of only ending busy", () => {
    expect(tsx).toContain("actionError")
    expect(tsx).toContain("登录失败")
    expect(tsx).toContain("签到失败")
    expect(tsx).toContain("切换账号失败")
    expect(tsx).toContain("删除账号失败")
  })

  it("offers a per-account delete entry only on non-active accounts", () => {
    // The backend refuses to delete the active account, so the button is gated
    // by row identity and uses an in-app confirmation (not window.confirm).
    expect(tsx).toContain("{a.id !== info.activeId && (")
    expect(tsx).toContain("onRemoveAccount")
    expect(tsx).toContain("confirmRemove")
    expect(tsx).not.toContain("window.confirm")
  })

  it("switches the displayed site immediately on tag click instead of waiting for the request", () => {
    // Previous behavior only called refresh(s) and left the dialog showing the
    // old site until the RPC resolved, which was the visible "卡顿".
    expect(tsx).toContain("selectedSite")
    expect(tsx).toContain("setSelectedSite(s)")
  })

  it("drops the optimistic site choice once the store reports it, so later switches stay reactive", () => {
    // If selectedSite is never cleared, `site()` freezes on the first clicked
    // site and clicking back to the other tag becomes a no-op.
    expect(tsx).toContain("setSelectedSite(null)")
    expect(tsx).toContain("q().site === selectedSite()")
  })

  it("rejects a superseded refresh so an older pending refresh cannot suppress a newer site click", () => {
    // Per-call busy gating was the other stall: a slow 刷新 held busy=true and
    // select() dropped the tag click. The guard must be keyed by request id.
    expect(tsx).toContain("refreshSeq")
    expect(tsx).not.toContain("if (busy()) return")
  })
})

describe("rate-limit cards", () => {
  const tsx = readFileSync(join(import.meta.dir, "dialog.tsx"), "utf8")
  const rl = (model: string, unlockAt: number | null, site: "cn" | "intl" = "intl", accountId = "acct"): RateLimitInfo => ({
    site, accountId, model, message: `${model} limited`, unlockAt,
  })

  it("picks the current model into current and keeps others separate", () => {
    const { current, others } = activeRateLimits(
      [rl("a", 1000), rl("b", 2000)], 0, "a", "intl",
    )
    expect(current?.model).toBe("a")
    expect(others.map((x) => x.model)).toEqual(["b"])
  })

  it("filters expired entries and keeps unlockAt=null", () => {
    const { current, others } = activeRateLimits(
      [rl("expired", 500), rl("unknown", null)], 1000, "nobody", "intl",
    )
    expect(current).toBeUndefined()
    expect(others.map((x) => x.model)).toEqual(["unknown"])
  })

  it("sorts by unlock time with unknown last", () => {
    const { others } = activeRateLimits(
      [rl("late", 3000), rl("unknown", null), rl("soon", 1000)], 0, "nobody", "intl",
    )
    expect(others.map((x) => x.model)).toEqual(["soon", "late", "unknown"])
  })

  it("does not pin a same-named model limited on the other site", () => {
    // Same model id on two sites is common (gpt-5.4 exists on both). A limit
    // recorded for the cn provider must never light up the intl model's card.
    const { current, others } = activeRateLimits(
      [rl("gpt-5.4", 1000, "cn"), rl("gpt-5.4", 2000, "intl")], 0, "gpt-5.4", "intl",
    )
    expect(current?.site).toBe("intl")
    expect(others.map((x) => x.site)).toEqual(["cn"])
  })

  it("leaves current undefined when only the other site's model is limited", () => {
    const { current, others } = activeRateLimits(
      [rl("gpt-5.4", 1000, "cn")], 0, "gpt-5.4", "intl",
    )
    expect(current).toBeUndefined()
    expect(others.map((x) => x.site)).toEqual(["cn"])
  })

  it("shows account-scoped copy for non-current limits", () => {
    expect(tsx).toContain("该账号有限流")
    expect(tsx).not.toContain("该站点有限流")
  })

  it("maps a CodeBuddy provider id to its site", () => {
    expect(siteOfProvider("codebuddy-cn")).toBe("cn")
    expect(siteOfProvider("codebuddy-intl")).toBe("intl")
    expect(siteOfProvider("codebuddy")).toBe("cn")
    expect(siteOfProvider("openai")).toBeUndefined()
  })

  it("renders a countdown consistent with the mockup copy", () => {
    // 12:00:00 local, plus 2m5s → 12:02:05
    const now = new Date(2026, 0, 1, 12, 0, 0).getTime()
    expect(countdown(now + 125_000, now)).toBe("约 2 分 5 秒后解除（12:02 解除）")
    expect(countdown(null, now)).toBe("解除时间未知，请稍后重试（成功请求后自动消失）")
  })
})

describe("dialog theme-aware styling", () => {
  const here = import.meta.dir
  const css = readFileSync(join(here, "dialog.css"), "utf8")
  const tsx = readFileSync(join(here, "dialog.tsx"), "utf8")

  it("derives colors from currentColor/color-mix rather than a hard-coded palette", () => {
    expect(css).toContain("currentColor")
    expect(css).toContain("color-mix")
    // No legacy hard-coded blue/purple that ignores the active theme.
    expect(tsx).not.toMatch(/#33508f|#4a3f9e|91,140,255/)
  })

  it("uses the scoped cq- classes that the injected stylesheet targets", () => {
    for (const cls of ["cq-tag", "cq-dot", "cq-amount", "cq-track", "cq-fill", "cq-hint", "cq-row", "cq-rl-card", "cq-rl-alert", "cq-rl-normal", "cq-rl-head", "cq-rl-countdown"]) {
      expect(css).toContain(`.${cls}`)
      expect(tsx).toContain(cls)
    }
  })

  it("keeps the upstream 429 message in the title, not as a rendered line", () => {
    // Multiple limits previously stacked a message line each, eating the dialog.
    // The raw upstream text belongs in a hover title so cards stay two lines.
    expect(tsx).toContain("title={r.message}")
    expect(tsx).not.toContain('class="cq-rl-msg"')
  })
})

describe("dialog status copy", () => {
  it("distinguishes a cached answer from a live one", () => {
    expect(q().status).toBe("ok")
    expect(q({ cached: true, ageSeconds: 12 }).status).toBe("cached")
    expect(q({ cached: true, ageSeconds: 12 }).ageSeconds).toBe(12)
  })

  it("marks an upstream failure as stale rather than live", () => {
    const v = q({ stale: true, error: "upstream HTTP 500" })
    expect(v.status).toBe("stale")
    expect(v.error).toBe("upstream HTTP 500")
  })
})
