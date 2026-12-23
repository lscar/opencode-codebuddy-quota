import { claimCheckin, fetchCheckinStatus } from "./checkin"
import type { ClaimResult, CheckinStatus } from "./checkin"
import type { SiteAuth } from "./login"
import type { Site } from "../shared"

/**
 * The state the wire/GUI sees for one site's check-in. `pending` is the only
 * trigger for the capsule's exclamation flag, so it must be false for intl
 * (no activity) and after a failed status read — otherwise we would flag a day
 * the user cannot act on.
 */
export interface CheckinReading extends CheckinStatus {
  site: Site
  fetchedAt: string | null
  stale: boolean
  error: string | null
}

export interface CheckinSource {
  read(site: Site, signal?: AbortSignal, accountId?: string): Promise<CheckinReading>
  claim(site: Site, accountId?: string): Promise<ClaimResult>
  /** Drop the cache and cancel the in-flight generation (account switch / login). */
  reset(site: Site, accountId?: string): void
}

export interface CheckinSourceDeps {
  authForSite: (site: Site, accountId?: string) => Promise<SiteAuth>
  fetchStatus?: typeof fetchCheckinStatus
  claim?: typeof claimCheckin
  now?: () => number
  ttlMs?: number
  onChecked?: (site: Site, accountId: string) => void
}

interface SiteState {
  cached: { reading: CheckinReading; at: number } | null
  failedAt: number | null
  lastError: string | null
  inflight: Promise<CheckinReading> | null
  /** Bumped by reset so a late result from an old account cannot write the cache. */
  epoch: number
}

const newState = (): SiteState => ({ cached: null, failedAt: null, lastError: null, inflight: null, epoch: 0 })

const empty = (site: Site, error: string): CheckinReading => ({
  site, active: false, checkedInToday: false, credit: null,
  fetchedAt: null, stale: true, error,
})

const fresh = (r: CheckinReading): CheckinReading => ({ ...r, stale: false, error: null })

/** Cache keyed by (site, accountId) so one account cannot starve or leak into
 * another. An omitted accountId maps to `${site}:${site}`, preserving the
 * legacy per-site behavior. */
export function createCheckinSource(deps: CheckinSourceDeps): CheckinSource {
  const now = deps.now ?? Date.now
  const ttl = deps.ttlMs ?? 60_000
  const fetchStatus = deps.fetchStatus ?? fetchCheckinStatus
  const claim = deps.claim ?? claimCheckin
  const states: Record<string, SiteState> = {}
  const keyOf = (site: Site, accountId?: string) => `${site}:${accountId ?? site}`
  const stateOf = (site: Site, accountId?: string): SiteState => {
    const key = keyOf(site, accountId)
    return states[key] ?? (states[key] = newState())
  }

  const fallback = (state: SiteState, site: Site, error: string): CheckinReading =>
    state.cached
      ? { ...state.cached.reading, stale: true, error }
      : empty(site, error)

  const load = async (
    site: Site, state: SiteState, signal?: AbortSignal, accountId?: string,
  ): Promise<CheckinReading> => {
    const epoch = state.epoch
    try {
      // ensureFresh rejects when there is no account or refresh failed — keep it
      // inside the try so a read never escapes as a rejected promise.
      const auth = await deps.authForSite(site, accountId)
      const status = await fetchStatus({ auth, signal })
      const reading: CheckinReading = {
        ...status, site, fetchedAt: new Date(now()).toISOString(), stale: false, error: null,
      }
      if (state.epoch !== epoch) return fresh(reading)
      state.cached = { reading, at: now() }
      state.failedAt = null
      state.lastError = null
      return fresh(reading)
    } catch (error) {
      const message = String((error as Error)?.message ?? error)
      if (state.epoch !== epoch) return fallback(state, site, message)
      state.failedAt = now()
      state.lastError = message
      return fallback(state, site, message)
    }
  }

  return {
    read(site, signal, accountId) {
      const state = stateOf(site, accountId)
      // The intl site has no check-in activity (verified against upstream: its
      // status is always active:false and daily-checkin returns 10001). Never
      // spend a request on it; the GUI already treats intl as no-activity.
      if (site === "intl") {
        return Promise.resolve({
          site: "intl", active: false, checkedInToday: false, credit: null,
          fetchedAt: null, stale: false, error: null,
        })
      }
      if (state.cached && now() - state.cached.at < ttl) {
        return Promise.resolve({ ...state.cached.reading })
      }
      if (state.failedAt !== null && now() - state.failedAt < ttl) {
        return Promise.resolve(fallback(state, site, state.lastError ?? "upstream unavailable"))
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
      const state = stateOf(site, accountId)
      const reading = await this.read(site, undefined, accountId)
      if (!reading.active) return { ok: false, unavailable: true }
      if (reading.checkedInToday) return { ok: true, alreadyCheckedIn: true, credit: 0 }
      const auth = await deps.authForSite(site, accountId)
      const result = await claim({ auth })
      if (result.ok) {
        const updated: CheckinReading = {
          ...reading, checkedInToday: true, credit: result.credit, stale: false, error: null,
          fetchedAt: new Date(now()).toISOString(),
        }
        state.cached = { reading: updated, at: now() }
        state.failedAt = null
        // Use the account whose token produced the result, not whatever account
        // is active now — the user may have switched during the claim.
        deps.onChecked?.(site, auth.id)
      }
      return result
    },
    reset(site, accountId) {
      const state = stateOf(site, accountId)
      state.epoch += 1
      state.cached = null
      state.failedAt = null
      state.lastError = null
      state.inflight = null
    },
  }
}
