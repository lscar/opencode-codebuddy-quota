import type { AccountBrief, CheckinState, RateLimitInfo, Site, SiteInfo } from "../shared"
import { signedPp } from "./pace"
import type { Quota } from "./quota"

/**
 * The two CodeBuddy providers map 1:1 to the sites their 429s are recorded under.
 * A model id can exist on both sites, so the composer's provider — not the bare
 * model name — decides which site's limit is "the current model's".
 */
export function siteOfProvider(providerId: string | undefined): Site | undefined {
  if (providerId === "codebuddy-cn") return "cn"
  if (providerId === "codebuddy-intl") return "intl"
  // The legacy single provider always pointed at the CN site.
  if (providerId === "codebuddy") return "cn"
  return undefined
}

/** Integer percent for the compact legend, clamped to 0..100. */
export const pctInt = (v: number | null): string =>
  v === null || !Number.isFinite(v) ? "—" : `${Math.max(0, Math.min(100, Math.round(v)))}%`

/**
 * Left offset of the elapsed-time marker on the shared bar. Both the credit
 * fill and the time marker grow from the left edge, so the marker sits at the
 * time percentage itself, not at its mirror.
 */
export const timeMarkerLeft = (timePct: number | null): number =>
  timePct === null || !Number.isFinite(timePct) ? 0 : Math.max(0, Math.min(100, timePct))

/** Direction + magnitude copy for the pace hint, driven only by diff's sign. */
export const paceHint = (diff: number | null): string => {
  if (diff === null || !Number.isFinite(diff)) return ""
  const dir = diff >= 0 ? "慢于" : "快于"
  return ` · ${dir}时间 ${signedPp(Math.abs(diff))}`
}

/**
 * Split the active limits for one site into the current model's card (if the
 * selected model is limited) and the rest. Expired entries are dropped here so
 * the ticking clock hides them; a `null` unlock time stays until a successful
 * request clears it server-side. Both `current` and `others` are disjoint.
 *
 * Matching uses both the model id and the current model's site (derived from
 * the composer's provider): the same model id exists on both sites, so a bare
 * name match would pin the wrong site's limit as "current". When the current
 * model's site is unknown, no entry is pinned — showing a different site's
 * limit as the current model's would be worse than showing none.
 */
export function activeRateLimits(
  rateLimits: RateLimitInfo[],
  now: number,
  currentModel: string | undefined,
  currentSite: Site | undefined,
): { current: RateLimitInfo | undefined; others: RateLimitInfo[] } {
  const active = rateLimits
    .filter((r) => r.unlockAt === null || r.unlockAt > now)
    .sort((a, b) => (a.unlockAt ?? Infinity) - (b.unlockAt ?? Infinity))
  const isCurrent = (r: RateLimitInfo) =>
    !!currentModel && !!currentSite && r.model === currentModel && r.site === currentSite
  const current = active.find(isCurrent)
  const others = active.filter((r) => !isCurrent(r))
  return { current, others }
}

/**
 * The one-line check-in status under the quota numbers. Returns null when there
 * is nothing actionable: no activity (intl), a failed status read, or no state.
 */
export function checkinLabel(c: CheckinState | null): { text: string; canClaim: boolean } | null {
  if (!c || !c.active || c.error !== null) return null
  if (c.checkedInToday) {
    const text = c.credit !== null && c.credit > 0
      ? `今日签到 · 已领取 +${c.credit} 积分`
      : "今日签到 · 已签到"
    return { text, canClaim: false }
  }
  return { text: "今日签到 · 未领取", canClaim: true }
}

/**
 * The site's accounts plus whether an "add" entry is offered. The add entry is
 * how a second account gets in: the login button is only reachable while a
 * site has no account at all, so without it a site with one account could
 * never gain another.
 */
export function accountRow(info: SiteInfo): {
  accounts: AccountBrief[]
  canAdd: boolean
  canSwitch: boolean
} {
  return {
    accounts: info.accounts,
    canAdd: true,
    canSwitch: info.accounts.length > 1,
  }
}

/** Countdown copy matching the mockup; null unlock time uses the fallback text. */
export function countdown(unlockAt: number | null, now: number): string {
  if (unlockAt === null) return "解除时间未知，请稍后重试（成功请求后自动消失）"
  const total = Math.max(0, Math.ceil((unlockAt - now) / 1000))
  const min = Math.floor(total / 60)
  const sec = total % 60
  const body = min > 0 ? `${min} 分 ${sec} 秒` : `${sec} 秒`
  const hh = new Date(unlockAt).getHours()
  const mm = new Date(unlockAt).getMinutes()
  const at = `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`
  return `约 ${body}后解除（${at} 解除）`
}

export function freshness(q: Quota): { text: string; color: string } {
  if (q.status === "error") return { text: "不可用", color: "#ff7a7a" }
  if (q.status === "cached") {
    return { text: q.ageSeconds === null ? "缓存" : `缓存（${q.ageSeconds} 秒前）`, color: "#ffb84d" }
  }
  if (q.status === "stale") return { text: "过期", color: "#ff7a7a" }
  return { text: "实时", color: "#3ddc97" }
}
