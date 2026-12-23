import type { CheckinState, RateLimitInfo, Site, SiteInfo, TravelState, TravelViewState } from "../shared"
import type { Reading } from "./quota-source"
import type { CheckinReading } from "./checkin-source"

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
  checkin: CheckinState | null
  travel: TravelState | null
}

/** The travel source's raw reading before the GUI projection in `toTravelState`. */
export interface TravelReading {
  site: Site
  active: boolean
  state: "idle" | "traveling" | "arrived" | "none"
  recordId: number
  rewardCredit: number
  arriveAt: number
  serverNow: number
  durationHours: number
  dailyLimitReached: boolean
  fetchedAt: string | null
  stale: boolean
  error: string | null
}

/**
 * `pending` is the capsule's exclamation flag. It must stay false when there is
 * no activity (intl) or the status read failed — flagging a day the user cannot
 * act on would be a false alarm.
 */
export function toCheckinState(reading: CheckinReading, recordedToday: boolean): CheckinState {
  return {
    site: reading.site,
    active: reading.active,
    checkedInToday: reading.checkedInToday || recordedToday,
    pending: reading.active && !reading.checkedInToday && !recordedToday && reading.error === null,
    credit: reading.credit,
    fetchedAt: reading.fetchedAt,
    stale: reading.stale,
    error: reading.error,
  }
}

/**
 * A local claimed record outranks any server state — this is the same guard as
 * check-in's `checkedInToday || recordedToday`, so a second device claiming can
 * never leave a stale "claim" button that would be rejected by the server.
 */
export function toTravelState(reading: TravelReading, claimedToday: boolean): TravelState {
  const arriveAt = Number.isFinite(reading.arriveAt) && reading.arriveAt > 0 ? reading.arriveAt : null
  const base: TravelState = {
    site: reading.site,
    active: reading.active,
    state: "done",
    canDepart: false,
    canClaim: false,
    rewardCredit: reading.rewardCredit,
    arriveAt,
    fetchedAt: reading.fetchedAt,
    stale: reading.stale,
    error: reading.error,
  }
  if (!reading.active) {
    return {
      ...base,
      rewardCredit: 0,
      arriveAt: null,
      fetchedAt: null,
      stale: false,
      error: null,
    }
  }
  let state: TravelViewState
  if (claimedToday) {
    state = "done"
  } else if (reading.state === "arrived" && reading.recordId > 0) {
    state = "arrived"
    base.canClaim = true
  } else if (reading.state === "traveling") {
    state = "traveling"
  } else if (reading.state === "idle" && !reading.dailyLimitReached) {
    state = "idle"
    base.canDepart = true
  } else {
    state = "done"
  }
  base.state = state
  return base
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
  checkin: CheckinState | null = null,
  travel: TravelState | null = null,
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
      checkin,
      travel,
    }
  }
  return {
    ok: true, stale: reading.stale, cached: reading.cached, ageSeconds: reading.ageSeconds,
    ...numbers, site: info.site, sites: info.sites, rateLimits, checkin, travel,
  }
}
