// Pure display logic for the quota dialog, shared by gui/dialog.js and tests.
// The host loads GUI plugins as plain CommonJS, so this file must stay
// dependency-free (beyond the sibling battery.js).
const { paceColor, clampPct } = require("./battery.js")

const DEFAULT_SITES = [
  { site: "cn", available: false, accounts: [], activeId: null },
  { site: "intl", available: false, accounts: [], activeId: null },
]

/** Same shell the pre-migration dialog fabricated for a site with no reading yet. */
function idleQuota(site, error) {
  return {
    status: error ? "error" : "ok",
    site,
    sites: DEFAULT_SITES,
    remaining: null,
    used: null,
    total: null,
    usedPct: null,
    timePct: null,
    diff: null,
    cycleStart: null,
    cycleEnd: null,
    resetAt: null,
    fetchedAt: null,
    ageSeconds: null,
    error: error || null,
    rateLimits: [],
    checkin: null,
    travel: null,
  }
}

function num(value) {
  const n = typeof value === "string" ? Number(value) : value
  return typeof n === "number" && Number.isFinite(n) ? n : null
}

function round2(n) {
  return Math.round(n * 100) / 100
}

/** "2026-10-28 00:00:00" is local time upstream; build it from parts to avoid UTC shifts. */
function parseLocalTime(value) {
  if (typeof value !== "string") return null
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(value.trim())
  if (!m) return null
  const y = Number(m[1])
  const mo = Number(m[2])
  const d = Number(m[3])
  const h = Number(m[4])
  const mi = Number(m[5])
  const s = Number(m[6])
  const t = new Date(y, mo - 1, d, h, mi, s).getTime()
  return Number.isFinite(t) ? t : null
}

function readRateLimits(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value) {
    if (!item || typeof item !== "object") continue
    if (item.site !== "cn" && item.site !== "intl") continue
    if (typeof item.model !== "string" || typeof item.message !== "string") continue
    if (item.unlockAt !== null && (typeof item.unlockAt !== "number" || !Number.isFinite(item.unlockAt))) continue
    out.push({
      site: item.site,
      // accountId is required on the wire; fall back to site only for an older server.
      accountId: typeof item.accountId === "string" ? item.accountId : item.site,
      model: item.model,
      message: item.message,
      unlockAt: item.unlockAt,
    })
  }
  return out
}

function readCheckin(value) {
  if (!value || typeof value !== "object") return null
  if (value.site !== "cn" && value.site !== "intl") return null
  if (typeof value.active !== "boolean" || typeof value.checkedInToday !== "boolean") return null
  if (typeof value.pending !== "boolean" || typeof value.stale !== "boolean") return null
  if (value.credit !== null && (typeof value.credit !== "number" || !Number.isFinite(value.credit))) return null
  if (value.fetchedAt !== null && typeof value.fetchedAt !== "string") return null
  if (value.error !== null && typeof value.error !== "string") return null
  return {
    site: value.site,
    active: value.active,
    checkedInToday: value.checkedInToday,
    pending: value.pending,
    credit: value.credit,
    fetchedAt: value.fetchedAt,
    stale: value.stale,
    error: value.error,
  }
}

function readTravel(value) {
  if (!value || typeof value !== "object") return null
  if (value.site !== "cn" && value.site !== "intl") return null
  if (typeof value.active !== "boolean" || typeof value.stale !== "boolean") return null
  if (value.state !== "idle" && value.state !== "traveling" && value.state !== "arrived" && value.state !== "done") return null
  if (typeof value.canDepart !== "boolean" || typeof value.canClaim !== "boolean") return null
  if (typeof value.rewardCredit !== "number" || !Number.isFinite(value.rewardCredit)) return null
  if (value.arriveAt !== null && (typeof value.arriveAt !== "number" || !Number.isFinite(value.arriveAt))) return null
  if (value.fetchedAt !== null && typeof value.fetchedAt !== "string") return null
  if (value.error !== null && typeof value.error !== "string") return null
  return {
    site: value.site,
    active: value.active,
    state: value.state,
    canDepart: value.canDepart,
    canClaim: value.canClaim,
    rewardCredit: value.rewardCredit,
    arriveAt: value.arriveAt,
    fetchedAt: value.fetchedAt,
    stale: value.stale,
    error: value.error,
  }
}

function timeProgress(startMs, endMs, atMs) {
  if (startMs === null || endMs === null || atMs === null) return null
  if (endMs <= startMs) return null
  const pct = ((atMs - startMs) / (endMs - startMs)) * 100
  return round2(Math.min(100, Math.max(0, pct)))
}

/**
 * Normalise the `read` RPC body into the dialog's Quota shape. When the payload
 * says `ok: false`, a previous reading for the same site is kept as stale
 * instead of being dropped.
 */
function normalizeQuota(payload, ctx) {
  const c = ctx || {}
  const now = typeof c.now === "number" ? c.now : Date.now()
  const fallback = c.fallback || null
  const unusable = (error, keepFallback, rateLimits, checkin, site, travel) => {
    if (keepFallback && fallback && fallback.remaining !== null && (!site || fallback.site === site)) {
      return { ...fallback, status: "stale", error, rateLimits, checkin, travel }
    }
    const empty = idleQuota(site || "cn", error)
    return { ...empty, status: "error", rateLimits, checkin, travel }
  }
  if (typeof payload !== "object" || payload === null) {
    return unusable(
      typeof payload === "string" ? `unexpected response: ${payload.slice(0, 80)}` : "empty response",
      true,
      [],
      null,
      null,
      null,
    )
  }
  const data = payload
  const rateLimits = readRateLimits(data.rateLimits)
  const checkin = readCheckin(data.checkin)
  const travel = readTravel(data.travel)
  const error = typeof data.error === "string" ? data.error : null
  const site = data.site === "intl" ? "intl" : "cn"
  if (data.ok !== true) return unusable(error || "quota service reported no reading", true, rateLimits, checkin, site, travel)

  const total = num(data.total)
  const used = num(data.used)
  const remaining = num(data.remaining)
  if (total === null || total <= 0 || used === null || remaining === null) {
    return unusable(error || "payload is missing a usable total/used/remaining", true, rateLimits, checkin, site, travel)
  }

  const cycleStart = typeof data.cycleStart === "string" ? data.cycleStart : null
  const cycleEnd = typeof data.cycleEnd === "string" ? data.cycleEnd : null
  const resetAt = typeof data.resetAt === "string" ? data.resetAt : null
  const fetchedAt = typeof data.fetchedAt === "string" ? data.fetchedAt : null
  const usedPct = round2((used / total) * 100)
  const parsedAt = fetchedAt ? Date.parse(fetchedAt) : NaN
  const atMs = Number.isFinite(parsedAt) ? parsedAt : now
  const timePct = timeProgress(parseLocalTime(cycleStart), parseLocalTime(resetAt) || parseLocalTime(cycleEnd), atMs)
  const diff = timePct !== null ? round2(timePct - usedPct) : null
  const status = data.stale === true ? "stale" : data.cached === true ? "cached" : "ok"
  const ageSeconds = num(data.ageSeconds)
  const sites = Array.isArray(data.sites)
    ? data.sites.filter((s) => s && (s.site === "cn" || s.site === "intl") && Array.isArray(s.accounts))
    : DEFAULT_SITES

  return {
    status,
    site,
    sites,
    remaining,
    used,
    total,
    usedPct,
    timePct,
    diff,
    cycleStart,
    cycleEnd,
    resetAt,
    fetchedAt,
    ageSeconds: ageSeconds === null ? null : Math.round(ageSeconds),
    error,
    rateLimits,
    checkin,
    travel,
  }
}

const fmtCredits = (value) => (value === null || value === undefined ? "—" : Number(value).toFixed(2))

const fmtPct = (value) => (value === null || value === undefined ? "—" : `${Number(value).toFixed(2)}%`)

const signedPp = (value) => {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—"
  if (value === 0) return "0.00 pp"
  return `${value > 0 ? "+" : "-"}${Math.abs(value).toFixed(2)} pp`
}

/** Integer percent for the compact legend, clamped to 0..100. */
const pctInt = (v) => (v === null || v === undefined || !Number.isFinite(v) ? "—" : `${Math.max(0, Math.min(100, Math.round(v)))}%`)

/** Left offset of the elapsed-time marker on the shared bar (grows from the left edge). */
const timeMarkerLeft = (timePct) => (timePct === null || !Number.isFinite(timePct) ? 0 : Math.max(0, Math.min(100, timePct)))

/** Direction + magnitude copy for the pace hint, driven only by diff's sign. */
function paceHint(diff) {
  if (diff === null || diff === undefined || !Number.isFinite(diff)) return ""
  const dir = diff >= 0 ? "慢于" : "快于"
  return ` · ${dir}时间 ${signedPp(Math.abs(diff))}`
}

/** Pace label; the warm-up rule matches paceColor so capsule and dialog agree. */
function paceLabel(q) {
  if (!q || q.diff === null || q.diff === undefined || q.timePct === null || q.timePct === undefined) return "unknown"
  if (q.timePct < 3) return "normal"
  if (q.diff >= 5) return "normal"
  if (q.diff >= 0) return "ahead"
  if (q.diff > -5) return "fast"
  return "over"
}

const PACE_TEXT = {
  normal: "节奏正常",
  ahead: "略慢于时间",
  fast: "略快于时间",
  over: "超支",
  unknown: "—",
}

const PACE_TONE = {
  normal: "normal",
  ahead: "normal",
  fast: "fast",
  over: "over",
  unknown: "fast",
}

/** Two-line pace card copy: headline includes the hint, body explains the direction. */
function paceCopy(q) {
  const label = paceLabel(q)
  const tone = PACE_TONE[label]
  const over = q && q.diff !== null && q.diff !== undefined && q.diff < 0
  return {
    label,
    tone,
    headline: `${PACE_TEXT[label]}${paceHint(q ? q.diff : null)}`,
    body: over
      ? "积分消耗快于时间流逝，按当前速度可能在周期末前用完，建议控制用量。"
      : "积分消耗慢于时间流逝，按当前速度可用到周期末。",
  }
}

/** The two CodeBuddy providers map 1:1 to the sites their 429s are recorded under. */
function siteOfProvider(providerId) {
  if (providerId === "codebuddy-cn") return "cn"
  if (providerId === "codebuddy-intl") return "intl"
  if (providerId === "codebuddy") return "cn"
  return undefined
}

/**
 * Split active limits for one site into the current model's card and the rest.
 * Expired entries are dropped; a null unlock time stays until a successful
 * request clears it server-side. Both results are disjoint.
 */
function activeRateLimits(rateLimits, now, currentModel, currentSite) {
  const list = Array.isArray(rateLimits) ? rateLimits : []
  const active = list
    .filter((r) => r && (r.unlockAt === null || r.unlockAt === undefined || r.unlockAt > now))
    .sort((a, b) => (a.unlockAt === null || a.unlockAt === undefined ? Infinity : a.unlockAt) - (b.unlockAt === null || b.unlockAt === undefined ? Infinity : b.unlockAt))
  const isCurrent = (r) => !!currentModel && !!currentSite && r.model === currentModel && r.site === currentSite
  const current = active.find(isCurrent)
  const others = active.filter((r) => !isCurrent(r))
  return { current, others }
}

/** Countdown copy; a null unlock time uses the fallback text. */
function countdown(unlockAt, now) {
  if (unlockAt === null || unlockAt === undefined) return "解除时间未知，请稍后重试（成功请求后自动消失）"
  const total = Math.max(0, Math.ceil((unlockAt - now) / 1000))
  const min = Math.floor(total / 60)
  const sec = total % 60
  const body = min > 0 ? `${min} 分 ${sec} 秒` : `${sec} 秒`
  // The Rune runtime runs in UTC, so local getters would show the unlock time
  // eight hours early. Upstream quotes reset times in UTC+8; render that zone
  // explicitly, independent of the host process timezone.
  const d = new Date(unlockAt + 8 * 60 * 60 * 1000)
  const at = `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`
  return `约 ${body}后解除（${at} 解除）`
}

/** One-line check-in status; null when there is nothing actionable. */
function checkinLabel(c) {
  if (!c || !c.active || c.error !== null) return null
  if (c.checkedInToday) {
    const text = c.credit !== null && c.credit > 0 ? `今日签到 · 已领取 +${c.credit} 积分` : "今日签到 · 已签到"
    return { text, canClaim: false }
  }
  return { text: "今日签到 · 未领取", canClaim: true }
}

/** Epoch ms -> UTC+8 "HH:MM", independent of the host process timezone. */
function arrivalHHMM(arriveAt) {
  if (typeof arriveAt !== "number" || !Number.isFinite(arriveAt)) return "--"
  const d = new Date(arriveAt + 8 * 60 * 60 * 1000)
  return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`
}

/** One-line cat-travel status; null when the row should stay hidden. */
function travelLabel(t) {
  // travel is undefined until the site read is ready; never throw on that.
  if (!t || !t.active || t.error !== null) return null
  if (t.state === "idle") return { text: "今日猫猫旅行 · 未派出", canDepart: true, canClaim: false }
  if (t.state === "traveling") {
    return { text: `今日猫猫旅行 · 旅行中，约 ${arrivalHHMM(t.arriveAt)} 到达`, canDepart: false, canClaim: false }
  }
  if (t.state === "arrived") {
    return { text: `今日猫猫旅行 · 已到达，待领取 +${t.rewardCredit} 积分`, canDepart: false, canClaim: true }
  }
  return { text: "今日猫猫旅行 · 已领取", canDepart: false, canClaim: false }
}

const SITE_LABEL = { cn: "国内站", intl: "国际站" }
const siteLabel = (site) => SITE_LABEL[site] || "国内站"

function siteUnavailable(sites, s) {
  const info = (sites || []).find((x) => x.site === s)
  return info ? !info.available : false
}

/** True when there is no reading for the site and it is not a login problem. */
function isErrorState(v, sites) {
  return v.status === "error" && !siteUnavailable(sites, v.site)
}

function freshness(q) {
  if (q.status === "error") return { text: "不可用", color: "#ff7a7a" }
  if (q.status === "cached") {
    return { text: q.ageSeconds === null || q.ageSeconds === undefined ? "缓存" : `缓存（${q.ageSeconds} 秒前）`, color: "#ffb84d" }
  }
  if (q.status === "stale") return { text: "过期", color: "#ff7a7a" }
  return { text: "实时", color: "#3ddc97" }
}

/**
 * Pick the reading the dialog shows for the chosen site. A site's own
 * snapshot is used when one exists; otherwise a loading shell is fabricated so
 * switching never borrows the other site's numbers or flashes "读取失败".
 */
function viewForSite(q, snapshots, site) {
  const snaps = snapshots || {}
  if (snaps[site]) return snaps[site]
  if (q && q.site === site) return q
  const base = q || idleQuota(site, null)
  return {
    ...base,
    status: "ok",
    site,
    remaining: null,
    used: null,
    total: null,
    usedPct: null,
    timePct: null,
    diff: null,
    cycleStart: null,
    cycleEnd: null,
    resetAt: null,
    fetchedAt: null,
    ageSeconds: null,
    error: null,
    rateLimits: [],
    checkin: null,
    travel: null,
  }
}

/**
 * Loading state: a site without a snapshot shows the loading card while its
 * read is pending (or before the pending flag reaches the dialog). An errored
 * shell is not loading, so a failed read stays visible.
 */
function isLoading(view, opts) {
  const o = opts || {}
  const hasSnapshot = !!o.hasSnapshot
  const pending = !!o.pending
  const okStatus = view.status !== "error" && view.status !== "stale"
  return (pending || !hasSnapshot) && view.remaining === null && okStatus
}

/** A short signature of the check-in state, for memo versions. */
function checkinKey(c) {
  if (!c) return ""
  return [c.site, c.active ? 1 : 0, c.checkedInToday ? 1 : 0, c.pending ? 1 : 0, c.credit, c.stale ? 1 : 0, c.error || ""].join(":")
}

/** A short signature of the travel state, for memo versions. */
function travelKey(t) {
  if (!t) return ""
  return [
    t.site,
    t.active ? 1 : 0,
    t.state,
    t.canDepart ? 1 : 0,
    t.canClaim ? 1 : 0,
    t.rewardCredit,
    t.arriveAt === null || t.arriveAt === undefined ? "" : t.arriveAt,
    t.fetchedAt || "",
    t.stale ? 1 : 0,
    t.error || "",
  ].join(":")
}

function accountRow(info) {
  return {
    accounts: info && Array.isArray(info.accounts) ? info.accounts : [],
    canAdd: true,
    canSwitch: !!info && Array.isArray(info.accounts) && info.accounts.length > 1,
  }
}

/** True while a session's current model + site should be pinned as the "current" card. */
function limitTitle(r, isCurrent) {
  return isCurrent ? `当前模型限流中 · ${r.model}` : `该账号有限流 · ${r.model}（非当前模型）`
}

module.exports = {
  DEFAULT_SITES,
  SITE_LABEL,
  idleQuota,
  normalizeQuota,
  parseLocalTime,
  fmtCredits,
  fmtPct,
  pctInt,
  timeMarkerLeft,
  paceHint,
  paceLabel,
  paceCopy,
  paceColor: (diff, timePct) => paceColor(diff, timePct),
  clampPct,
  signedPp,
  siteOfProvider,
  activeRateLimits,
  countdown,
  checkinLabel,
  siteLabel,
  siteUnavailable,
  isErrorState,
  freshness,
  viewForSite,
  isLoading,
  accountRow,
  checkinKey,
  readTravel,
  travelLabel,
  travelKey,
  arrivalHHMM,
  limitTitle,
}
