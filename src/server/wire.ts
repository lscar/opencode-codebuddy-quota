import type { RateLimitInfo, SiteInfo } from "../shared"
import type { Reading } from "./quota-source"

/** The object the RPC returns; the fields mirror `rpc.ts`'s output schema. */
export interface WireReading {
  ok: boolean
  stale: boolean
  /** Served from the 30-second cache: the numbers are real but not from this call. */
  cached: boolean
  /** How old the numbers are, in whole seconds. */
  ageSeconds: number | null
  remaining: number | null
  used: number | null
  total: number | null
  cycleStart: string | null
  cycleEnd: string | null
  resetAt: string | null
  fetchedAt: string | null
  error: string | null
  site: "cn" | "intl"
  sites: SiteInfo[]
  /** Active model-level limits for the requested site; empty when none. */
  rateLimits: RateLimitInfo[]
}

/**
 * `ok` answers "do we have numbers", `stale` answers "did the latest attempt
 * fail". A reading with numbers but a failed refresh is `ok: true, stale: true`
 * — the GUI shows the old figure marked stale. Only a source that never
 * succeeded says `ok: false`, which the GUI treats as unavailable rather than
 * as a stale number.
 */
export function toWireReading(
  reading: Reading,
  info: { site: "cn" | "intl"; sites: SiteInfo[] },
  rateLimits: RateLimitInfo[] = [],
): WireReading {
  const numbers = {
    remaining: reading.remaining,
    used: reading.used,
    total: reading.total,
    cycleStart: reading.cycleStart,
    cycleEnd: reading.cycleEnd,
    resetAt: reading.resetAt,
    fetchedAt: reading.fetchedAt,
    error: reading.error,
  }
  if (reading.fetchedAt === null) {
    return {
      ok: false,
      stale: true,
      cached: false,
      ageSeconds: null,
      ...numbers,
      remaining: null,
      used: null,
      total: null,
      cycleStart: null,
      cycleEnd: null,
      resetAt: null,
      fetchedAt: null,
      site: info.site,
      sites: info.sites,
      rateLimits,
    }
  }
  return {
    ok: true, stale: reading.stale, cached: reading.cached, ageSeconds: reading.ageSeconds,
    ...numbers, site: info.site, sites: info.sites, rateLimits,
  }
}
