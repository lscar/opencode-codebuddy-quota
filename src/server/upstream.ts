import { apiHeaders } from "./headers"
import type { SiteAuth } from "./login"
import { withRetry } from "./retry"

export interface UpstreamReading {
  remaining: number
  used: number
  total: number
  cycleStart: string | null
  cycleEnd: string | null
  resetAt: string | null
  fetchedAt: string
}

export interface FetchUpstreamOptions {
  auth: SiteAuth
  signal?: AbortSignal
  fetchImpl?: typeof fetch
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

const num = (v: unknown): number => {
  const n = typeof v === "string" ? Number(v) : v
  return typeof n === "number" && Number.isFinite(n) ? n : 0
}

/**
 * Personal (non-enterprise) accounts cannot use get-enterprise-user-usage: the
 * gateway rejects a personal JWT with 400/403. Their quota lives in resource
 * packages returned by get-user-resource. Sum every package's cycle figures
 * (the user chose "sum all packages"), but take the cycle boundaries from the
 * main plan; fall back to the earliest cycle end when no main plan is present.
 */
async function fetchUserResource(
  auth: SiteAuth,
  opts: FetchUpstreamOptions,
): Promise<UpstreamReading> {
  const doFetch = opts.fetchImpl ?? fetch
  // Resource endpoint is on the intl endpoint host for personal accounts.
  const url = `${auth.endpoint}/v2/billing/meter/get-user-resource`
  const response = await withRetry(async () => {
    const res = await doFetch(url, {
      method: "POST",
      headers: { ...apiHeaders(auth), "Content-Type": "application/json" },
      body: "{}",
      signal: opts.signal,
    })
    if (!res.ok) throw new Error(`upstream HTTP ${res.status}`)
    return res
  }, { signal: opts.signal, sleep: opts.sleep })
  const payload = (await response.json()) as {
    code?: number
    msg?: string
    data?: { Response?: { Data?: { Accounts?: Array<Record<string, unknown>> } } }
  }
  if (payload?.code !== 0) throw new Error(`upstream code ${payload?.code}: ${payload?.msg || "unknown"}`)
  const accounts = payload.data?.Response?.Data?.Accounts ?? []
  if (!Array.isArray(accounts) || accounts.length === 0) {
    throw new Error("upstream payload has no resource packages")
  }
  let remaining = 0
  let total = 0
  const ends: string[] = []
  // The cycle boundaries (progress bar + reset time) follow the main plan, not
  // whichever bonus package happens to expire first. A main plan is the base
  // subscription: its name says "Plan"/"Subscription", or its CapacityType is 4
  // (observed on the free monthly plan). Bonus packs are CapacityType 1.
  let main: Record<string, unknown> | null = null
  for (const a of accounts) {
    const rem = num(a.CycleCapacityRemainPrecise ?? a.CapacityRemainPrecise)
    const size = num(a.CycleCapacitySizePrecise ?? a.CapacitySizePrecise)
    remaining += rem
    total += size
    if (typeof a.CycleEndTime === "string") ends.push(a.CycleEndTime)
    if (
      !main &&
      (/plan|subscription|主套餐|基础套餐/i.test(String(a.PackageName ?? "")) ||
        num(a.CapacityType) === 4)
    ) {
      main = a
    }
  }
  if (!Number.isFinite(total) || total <= 0) throw new Error("upstream payload is missing capacity figures")
  // Sort by parsed time, not lexical order (formats may include T/ms/timezone).
  const sorted = ends
    .map((s) => ({ s, t: new Date(s).getTime() }))
    .filter((e) => Number.isFinite(e.t))
    .sort((a, b) => a.t - b.t)
  const earliest = sorted[0]?.s ?? null
  const mainEnd = main && typeof main.CycleEndTime === "string" ? main.CycleEndTime : null
  const reset = mainEnd ?? earliest
  // Keep the start from the same source as the end. If the main plan has no end
  // (so reset falls back to the earliest bonus package), a main-only start would
  // pair boundaries from different packages and skew the time ratio.
  const cycleStart =
    mainEnd !== null && main && typeof main.CycleStartTime === "string" ? main.CycleStartTime : null
  const at = opts.now ? opts.now() : Date.now()
  return {
    remaining: Math.max(0, remaining),
    used: Math.max(0, total - remaining),
    total,
    cycleStart,
    cycleEnd: reset,
    resetAt: reset,
    fetchedAt: new Date(at).toISOString(),
  }
}

/**
 * Fetch the site's cycle usage with its JWT. Enterprise accounts (with an
 * enterpriseId claim) use get-enterprise-user-usage; personal accounts fall
 * back to get-user-resource. For the enterprise endpoint the host is
 * `usageHost`, while `x-domain` stays the endpoint host from `apiHeaders`
 * (never the realm domain — that triggers 12403).
 */
export async function fetchUpstream(opts: FetchUpstreamOptions): Promise<UpstreamReading> {
  if (!opts.auth.enterpriseId) return fetchUserResource(opts.auth, opts)

  const doFetch = opts.fetchImpl ?? fetch
  const url = `${opts.auth.usageHost}/v2/billing/meter/get-enterprise-user-usage`
  const response = await withRetry(async () => {
    const res = await doFetch(url, {
      method: "POST",
      headers: { ...apiHeaders(opts.auth), "Content-Type": "application/json" },
      body: "{}",
      signal: opts.signal,
    })
    if (!res.ok) throw new Error(`upstream HTTP ${res.status}`)
    return res
  }, { signal: opts.signal, sleep: opts.sleep })

  const payload = (await response.json()) as {
    code?: number
    msg?: string
    data?: Record<string, unknown>
  }
  if (payload?.code !== 0) throw new Error(`upstream code ${payload?.code}: ${payload?.msg || "unknown"}`)

  const data = payload.data ?? {}
  const used = Number(data.credit)
  const total = Number(data.limitNum)
  if (!Number.isFinite(used) || !Number.isFinite(total)) {
    throw new Error("upstream payload is missing credit/limitNum")
  }

  const at = opts.now ? opts.now() : Date.now()
  return {
    remaining: Math.max(0, total - used),
    used,
    total,
    cycleStart: typeof data.cycleStartTime === "string" ? data.cycleStartTime : null,
    cycleEnd: typeof data.cycleEndTime === "string" ? data.cycleEndTime : null,
    resetAt: typeof data.cycleResetTime === "string" ? data.cycleResetTime : null,
    fetchedAt: new Date(at).toISOString(),
  }
}
