import type { CheckinState, RateLimitInfo, Site, SiteInfo } from "../shared"

export type QuotaStatus = "ok" | "cached" | "stale" | "error"

export interface Quota {
  status: QuotaStatus
  site: Site
  sites: SiteInfo[]
  remaining: number | null
  used: number | null
  total: number | null
  usedPct: number | null
  timePct: number | null
  diff: number | null
  cycleStart: string | null
  cycleEnd: string | null
  resetAt: string | null
  fetchedAt: string | null
  /** Age of the numbers in whole seconds, as the server counted it. */
  ageSeconds: number | null
  error: string | null
  /** Active model-level limits for the current site. */
  rateLimits: RateLimitInfo[]
  /** Today's check-in state for the current site, on the current account. */
  checkin: CheckinState | null
}

export interface NormalizeContext {
  now: number
  fallback?: Quota | null
}

const round2 = (n: number) => Math.round(n * 100) / 100

function num(value: unknown): number | null {
  const n = typeof value === "string" ? Number(value) : value
  return typeof n === "number" && Number.isFinite(n) ? n : null
}

/**
 * "2026-10-28 00:00:00" is the upstream's local-time format. `new Date(str)` treats it
 * as UTC in some engines, which would shift timePct by the UTC offset, so parse the
 * parts by hand into local time.
 */
export function parseLocalTime(value: unknown): number | null {
  if (typeof value !== "string") return null
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(value.trim())
  if (!m) return null
  const [, y, mo, d, h, mi, s] = m.map(Number)
  const t = new Date(y, mo - 1, d, h, mi, s).getTime()
  return Number.isFinite(t) ? t : null
}

const DEFAULT_SITES: SiteInfo[] = [
  { site: "cn", available: false, accounts: [], activeId: null },
  { site: "intl", available: false, accounts: [], activeId: null },
]

function empty(status: QuotaStatus, error: string | null, rateLimits: RateLimitInfo[] = []): Quota {
  return {
    status,
    site: "cn",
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
    error,
    rateLimits,
    checkin: null,
  }
}

function timeProgress(
  startMs: number | null,
  endMs: number | null,
  atMs: number | null,
): number | null {
  if (startMs === null || endMs === null || atMs === null) return null
  if (endMs <= startMs) return null
  // A fetched time outside the cycle (clock skew, a stale cached reading carried
  // across a reset) would otherwise render -87% or 110%, desyncing formatPct and
  // paceColor from the already-clamped progress bar.
  const pct = ((atMs - startMs) / (endMs - startMs)) * 100
  return round2(Math.min(100, Math.max(0, pct)))
}

/** Keep only well-formed rate-limit notices from the wire. */
function readRateLimits(value: unknown): RateLimitInfo[] {
  if (!Array.isArray(value)) return []
  const out: RateLimitInfo[] = []
  for (const item of value) {
    if (!item || typeof item !== "object") continue
    const r = item as Record<string, unknown>
    if (r.site !== "cn" && r.site !== "intl") continue
    if (typeof r.model !== "string" || typeof r.message !== "string") continue
    if (r.unlockAt !== null && (typeof r.unlockAt !== "number" || !Number.isFinite(r.unlockAt))) continue
    out.push({
      site: r.site,
      // accountId is required on the wire; fall back to site only for an older
      // server so the notice still renders instead of being dropped entirely.
      accountId: typeof r.accountId === "string" ? r.accountId : r.site,
      model: r.model,
      message: r.message,
      unlockAt: r.unlockAt as number | null,
    })
  }
  return out
}

/** Keep only well-formed check-in state from the wire. */
function readCheckin(value: unknown): CheckinState | null {
  if (!value || typeof value !== "object") return null
  const c = value as Record<string, unknown>
  if (c.site !== "cn" && c.site !== "intl") return null
  if (typeof c.active !== "boolean" || typeof c.checkedInToday !== "boolean") return null
  if (typeof c.pending !== "boolean" || typeof c.stale !== "boolean") return null
  if (c.credit !== null && (typeof c.credit !== "number" || !Number.isFinite(c.credit))) return null
  if (c.fetchedAt !== null && typeof c.fetchedAt !== "string") return null
  if (c.error !== null && typeof c.error !== "string") return null
  return {
    site: c.site,
    active: c.active,
    checkedInToday: c.checkedInToday,
    pending: c.pending,
    credit: c.credit as number | null,
    fetchedAt: c.fetchedAt as string | null,
    stale: c.stale,
    error: c.error as string | null,
  }
}

export function normalizeQuota(payload: unknown, ctx: NormalizeContext): Quota {
  /**
   * `keepFallback` separates two different failures:
   * - the server said `ok: false` — it is unavailable, and a previous reading
   *   must not be dressed up as merely stale, so the fallback is dropped;
   * - the answer arrived but is unusable — the numbers are bad, not the line,
   *   so the last good reading still describes the quota.
   *
   * `rateLimits` and `checkin` are explicit arguments (not closure reads) so the
   * early return below cannot hit a temporal dead zone.
   */
  const unusable = (
    error: string,
    keepFallback: boolean,
    rateLimits: RateLimitInfo[],
    checkin: CheckinState | null,
  ): Quota =>
    keepFallback && ctx.fallback
      ? { ...ctx.fallback, status: "stale", error, rateLimits, checkin }
      : { ...empty("error", error, rateLimits), checkin }

  if (typeof payload !== "object" || payload === null) {
    return unusable(
      typeof payload === "string"
        ? `unexpected response: ${payload.slice(0, 80)}`
        : "empty response",
      true,
      [],
      null,
    )
  }

  const data = payload as Record<string, unknown>
  const rateLimits = readRateLimits(data.rateLimits)
  const checkin = readCheckin(data.checkin)
  const error = typeof data.error === "string" ? data.error : null

  if (data.ok !== true) return unusable(error ?? "quota service reported no reading", false, rateLimits, checkin)

  const total = num(data.total)
  const used = num(data.used)
  const remaining = num(data.remaining)
  if (total === null || total <= 0 || used === null || remaining === null) {
    return unusable(error ?? "payload is missing a usable total/used/remaining", true, rateLimits, checkin)
  }

  const cycleStart = typeof data.cycleStart === "string" ? data.cycleStart : null
  const cycleEnd = typeof data.cycleEnd === "string" ? data.cycleEnd : null
  const resetAt = typeof data.resetAt === "string" ? data.resetAt : null
  const fetchedAt = typeof data.fetchedAt === "string" ? data.fetchedAt : null

  const usedPct = round2((used / total) * 100)
  // Date.parse answers NaN for an unparseable string, and `NaN ?? x` is NaN, so
  // guard with isFinite rather than relying on a nullish fallback. An unknown
  // fetch time cannot anchor the time progress: falling back to "now" would make
  // the pace drift with every render, so report no progress instead.
  const parsedAt = fetchedAt ? Date.parse(fetchedAt) : NaN
  const atMs = Number.isFinite(parsedAt) ? parsedAt : null
  // The cycle ends when the next one starts, not on its last second, so progress
  // reaches 100% exactly when the allowance resets. Using `cycleEnd` (23:59:59)
  // would read as "period over" a second before the credits come back.
  const timePct = timeProgress(
    parseLocalTime(cycleStart),
    parseLocalTime(resetAt) ?? parseLocalTime(cycleEnd),
    atMs,
  )
  // Time progress minus spend progress: positive means the credits are being
  // used more slowly than the cycle is passing, which is the healthy direction.
  const diff =
    usedPct !== null && timePct !== null && Number.isFinite(timePct) ? round2(timePct - usedPct) : null

  const status: QuotaStatus =
    data.stale === true ? "stale" : data.cached === true ? "cached" : "ok"
  const ageSeconds = num(data.ageSeconds)
  const site: Site = data.site === "intl" ? "intl" : "cn"
  const sites: SiteInfo[] = Array.isArray(data.sites)
    ? (data.sites as SiteInfo[]).filter(
        (s) => s && (s.site === "cn" || s.site === "intl") && Array.isArray(s.accounts),
      )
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
    error: error ?? null,
    rateLimits,
    checkin,
  }
}

/** The number inside the capsule: remaining share as a whole 0..100, no percent sign. */
export function remainingPercent(q: Quota): number | null {
  if (q.total === null || q.total <= 0) return null
  // Derive from used rather than trusting `remaining`: the upstream clamps remaining
  // to >= 0, so an overrun would otherwise read as a healthy 89%.
  const used = q.used
  if (used === null) {
    if (q.remaining === null) return null
    return Math.min(100, Math.max(0, Math.round((q.remaining / q.total) * 100)))
  }
  const pct = Math.round(((q.total - used) / q.total) * 100)
  return Math.min(100, Math.max(0, pct))
}

/**
 * The remaining share at full precision, for every label that is not the capsule.
 * The capsule rounds it to a whole number; the tooltip and the dialog must agree
 * with each other, so both read this one function.
 */
export function remainingShare(q: Quota): number | null {
  if (q.usedPct === null || q.used === null || q.total === null) return null
  const pct = 100 - q.usedPct
  return Math.max(0, Math.round(pct * 100) / 100)
}
