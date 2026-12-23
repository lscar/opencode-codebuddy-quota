import { localDate } from "./checkin-record"
import type { SiteAuth } from "./login"
import type { Site } from "../shared"
import type { TravelReading } from "./wire"
import { TRAVEL_LOCATION_ID, type TravelArrivingEvent } from "./travel-all"
import {
  claimTravel as callClaimTravel,
  departTravel as callDepartTravel,
  getBuddyInfo,
  getTravelStatus,
  isTravelBusinessReject,
  type BuddyInfoResult,
  type TravelStatusInfo,
} from "./travel"
import {
  isClaimedToday as readIsClaimedToday,
  markClaimed as writeClaimed,
  markTravelled as writeTravelled,
  readTravelRecord,
} from "./travel-record"

export interface TravelSource {
  read(site: Site, signal?: AbortSignal, accountId?: string): Promise<TravelReading>
  claim(site: Site, accountId?: string): Promise<{ ok: boolean; credit: number; error: string | null }>
  depart(site: Site, accountId?: string): Promise<{ ok: boolean; error: string | null }>
  reset(site: Site, accountId?: string): void
}

export interface TravelSourceDeps {
  authForSite: (site: Site, accountId?: string) => Promise<SiteAuth>
  fetchStatus?: (auth: SiteAuth, signal?: AbortSignal) => Promise<{ buddy: BuddyInfoResult; status: TravelStatusInfo }>
  departTravel?: (auth: SiteAuth, locationId: number) => Promise<void>
  claimTravel?: (auth: SiteAuth, recordId: number) => Promise<{ credit: number }>
  markTravelled?: (accountId: string, date: string) => void
  markClaimed?: (accountId: string, date: string, info?: { arriveAt?: number; recordId?: number }) => void
  isClaimedToday?: (accountId: string, date: string) => boolean
  /** Cancel the session's arrival timer for this account (claim only). */
  onChange?: (accountId: string) => void
  /** Arm the arrival timer after a departure, using the re-read status. */
  onArriving?: (event: TravelArrivingEvent) => void
  /** Log a non-fatal local record write failure. */
  log?: (message: string) => void
  now?: () => number
  ttlMs?: number
}

interface KeyState {
  cached: { reading: TravelReading; at: number } | null
  failedAt: number | null
  lastError: string | null
  inflight: Promise<TravelReading> | null
  /** Bumped by reset/invalidation so a late result cannot write the cache. */
  epoch: number
}

const newState = (): KeyState => ({
  cached: null, failedAt: null, lastError: null, inflight: null, epoch: 0,
})

/** GUI hides the whole row on active:false, so a failure must never look active. */
const inactive = (site: Site, error: string | null = null, stale = false): TravelReading => ({
  site, active: false, state: "none", recordId: 0, rewardCredit: 0,
  arriveAt: 0, serverNow: 0, durationHours: 0, dailyLimitReached: false,
  fetchedAt: null, stale, error,
})

const VIEW_STATES: readonly TravelReading["state"][] = ["idle", "traveling", "arrived"]
const stateOf = (raw: string): TravelReading["state"] =>
  VIEW_STATES.includes(raw as TravelReading["state"]) ? raw as TravelReading["state"] : "none"

export function createTravelSource(deps: TravelSourceDeps): TravelSource {
  const now = deps.now ?? Date.now
  const ttl = deps.ttlMs ?? 60_000
  const authForSite = deps.authForSite
  const fetchStatus = deps.fetchStatus ?? (async (auth: SiteAuth, signal?: AbortSignal) => {
    const [buddy, status] = await Promise.all([
      getBuddyInfo({ auth, signal }),
      getTravelStatus({ auth, signal }),
    ])
    return { buddy, status }
  })
  const departTravel = deps.departTravel ?? ((auth: SiteAuth, locationId: number) =>
    callDepartTravel({ auth, locationId }))
  const claimTravel = deps.claimTravel ?? ((auth: SiteAuth, recordId: number) =>
    callClaimTravel({ auth, recordId }))
  const markTravelled = deps.markTravelled ?? writeTravelled
  const markClaimed = deps.markClaimed ?? writeClaimed
  const isClaimedToday = deps.isClaimedToday ??
    ((accountId: string, date: string) => readIsClaimedToday(readTravelRecord(), accountId, date))

  const states = new Map<string, KeyState>()
  const key = (site: Site, accountId?: string): string => `${site}:${accountId ?? site}`
  const stateFor = (k: string): KeyState => {
    let state = states.get(k)
    if (!state) {
      state = newState()
      states.set(k, state)
    }
    return state
  }
  const invalidate = (k: string): void => {
    const state = stateFor(k)
    state.epoch += 1
    state.cached = null
    state.failedAt = null
    state.lastError = null
    state.inflight = null
  }

  const compose = (site: Site, buddy: BuddyInfoResult, status: TravelStatusInfo, at: number): TravelReading => {
    // A buddy without a usable name is not actionable — same rule as getBuddyInfo.
    if (!buddy.hasBuddy || typeof buddy.buddyName !== "string" || buddy.buddyName.length === 0) {
      return inactive(site)
    }
    return {
      site,
      active: true,
      state: stateOf(status.state),
      recordId: status.recordId,
      rewardCredit: status.rewardCredit,
      arriveAt: status.arriveAt,
      serverNow: status.serverNow,
      durationHours: status.durationHours,
      dailyLimitReached: status.dailyLimitReached,
      fetchedAt: new Date(at).toISOString(),
      stale: false,
      error: null,
    }
  }

  const load = async (site: Site, state: KeyState, signal: AbortSignal | undefined, accountId?: string): Promise<TravelReading> => {
    const epoch = state.epoch
    if (signal?.aborted) {
      return inactive(site, String(signal.reason ?? "aborted"), true)
    }
    try {
      const auth = await authForSite(site, accountId)
      const { buddy, status } = await fetchStatus(auth, signal)
      const reading = compose(site, buddy, status, now())
      if (state.epoch === epoch) {
        state.cached = { reading, at: now() }
        state.failedAt = null
        state.lastError = null
      }
      return reading
    } catch (error) {
      const message = String((error as Error)?.message ?? error)
      if (state.epoch === epoch) {
        state.failedAt = now()
        state.lastError = message
      }
      return inactive(site, message, true)
    }
  }

  return {
    read(site, signal, accountId) {
      // Travel (like check-in) is a CN-only personal-account activity; never
      // spend a request on intl.
      if (site === "intl") return Promise.resolve(inactive("intl"))
      const k = key(site, accountId)
      const state = stateFor(k)
      if (state.cached && now() - state.cached.at < ttl) {
        return Promise.resolve({ ...state.cached.reading })
      }
      if (state.failedAt !== null && now() - state.failedAt < ttl) {
        return Promise.resolve(inactive(site, state.lastError ?? "upstream unavailable", true))
      }
      if (!state.inflight) {
        const pending = load(site, state, signal, accountId).finally(() => {
          if (state.inflight === pending) state.inflight = null
        })
        state.inflight = pending
      }
      return state.inflight
    },

    async claim(site, accountId) {
      // A local claimed mark outranks any server state — even a stale timer must
      // not call the claim endpoint again (mirrors travel-wiring.claimOnce).
      if (accountId !== undefined && isClaimedToday(accountId, localDate(now()))) {
        return { ok: true, credit: 0, error: null }
      }
      let auth: SiteAuth
      try {
        auth = await authForSite(site, accountId)
      } catch (error) {
        return { ok: false, credit: 0, error: String((error as Error)?.message ?? error) }
      }
      const account = accountId ?? auth.id
      if (accountId === undefined && isClaimedToday(account, localDate(now()))) {
        return { ok: true, credit: 0, error: null }
      }
      try {
        // claimTravel needs a recordId, but claim() has no such parameter: take
        // a fresh status read with the same credential used for the claim.
        const { status } = await fetchStatus(auth)
        if (status.state !== "arrived" || status.recordId <= 0) {
          // Another device may have claimed since the cached arrived reading;
          // drop it so the GUI does not keep showing a dead 领取 button.
          invalidate(key(site, accountId))
          return { ok: true, credit: 0, error: null }
        }
        let credit = 0
        let businessReject = false
        try {
          const result = await claimTravel(auth, status.recordId)
          credit = result.credit
        } catch (error) {
          if (!isTravelBusinessReject(error)) {
            return { ok: false, credit: 0, error: String((error as Error)?.message ?? error) }
          }
          businessReject = true
        }
        // Another device can claim between the status read and our claim; treat
        // that as done and persist the same way the startup path does.
        const info = businessReject
          ? { recordId: status.recordId }
          : { recordId: status.recordId, arriveAt: status.arriveAt }
        // The upstream claim already succeeded: a local record write failure
        // must not be reported as a claim failure (mirrors travel-wiring.claimOnce).
        try {
          markClaimed(account, localDate(now()), info)
        } catch (error) {
          deps.log?.(`本地记录写入失败 [${account}]: ${String((error as Error)?.message ?? error)}`)
        }
        deps.onChange?.(account)
        invalidate(key(site, accountId))
        return { ok: true, credit, error: null }
      } catch (error) {
        return { ok: false, credit: 0, error: String((error as Error)?.message ?? error) }
      }
    },

    async depart(site, accountId) {
      let auth: SiteAuth
      try {
        auth = await authForSite(site, accountId)
      } catch (error) {
        return { ok: false, error: String((error as Error)?.message ?? error) }
      }
      const account = accountId ?? auth.id
      try {
        try {
          await departTravel(auth, TRAVEL_LOCATION_ID)
        } catch (error) {
          // A business rejection here means "already departed" — another device
          // (or a previous click) started the trip, so continue normally.
          if (!isTravelBusinessReject(error)) throw error
        }
        // Only the date mark — a structured `traveling` entry shares the same
        // account key and would overwrite it, and the automatic path writes the
        // date mark alone on departure.
        markTravelled(account, localDate(now()))
        // The cached reading (if any) still says "idle"; drop it so the GUI's
        // post-depart read refetches "traveling" instead of re-showing 派出.
        invalidate(key(site, accountId))
        let post: TravelStatusInfo | null = null
        try {
          post = (await fetchStatus(auth)).status
        } catch {
          // The departure succeeded; a failed re-read must not surface as an
          // error nor throw. onArriving with zeros is a no-op for the scheduler.
        }
        deps.onArriving?.({
          accountId: account,
          site,
          arriveAt: post?.arriveAt ?? 0,
          serverNow: post?.serverNow ?? 0,
          durationHours: post?.durationHours ?? 0,
        })
        return { ok: true, error: null }
      } catch (error) {
        return { ok: false, error: String((error as Error)?.message ?? error) }
      }
    },

    reset(site, accountId) {
      if (accountId !== undefined) {
        invalidate(key(site, accountId))
        return
      }
      const prefix = `${site}:`
      for (const k of states.keys()) {
        if (k.startsWith(prefix)) invalidate(k)
      }
    },
  }
}
