import type { AccountRef } from "./checkin-all"
import { isTravelled, markTravelled, readTravelRecord } from "./travel-record"
import { createTravelScheduler } from "./travel-schedule"
import {
  claimTravel,
  departTravel,
  getBuddyInfo,
  getTravelStatus,
  type BuddyInfoResult,
  type TravelStatusInfo,
} from "./travel"
import { runTravelAll } from "./travel-all"
import type { SiteAuth } from "./login"
import type { Site } from "../shared"

export interface TravelWiringDeps {
  accounts: () => AccountRef[]
  fresh: (site: Site, accountId: string) => Promise<SiteAuth>
  log: (m: string) => void
  onChange?: () => void
  now?: () => number
  timer?: { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(id: unknown): void }
  // Optional fetcher overrides for tests; default to the real travel.ts functions.
  buddyInfo?: (auth: SiteAuth) => Promise<BuddyInfoResult>
  travelStatus?: (auth: SiteAuth) => Promise<TravelStatusInfo>
  depart?: (auth: SiteAuth, locationId: number) => Promise<void>
  claim?: (auth: SiteAuth, recordId: number) => Promise<{ credit: number }>
}

export interface TravelWiring {
  run(): Promise<void>
  cancel(): void
}

/**
 * Adapts the one-shot travel pass and the in-session arrival watcher into a
 * single server-side unit: `run()` advances every account once and arms arrival
 * timers, while the timers claim an arrived trip through `claimOnce`. Keeping
 * this glue out of `server.ts` makes the whole wiring testable with injected
 * fetchers and a fake timer.
 */
export function createTravelWiring(deps: TravelWiringDeps): TravelWiring {
  const now = deps.now ?? Date.now
  const travelStatus = deps.travelStatus ?? ((auth: SiteAuth) => getTravelStatus({ auth }))
  const claim = deps.claim ?? ((auth: SiteAuth, recordId: number) => claimTravel({ auth, recordId }))

  // One action at arrival, driven by the server's live state. Exceptions are
  // deliberately not swallowed: the scheduler logs and drops the timer, so a
  // failed fetch never loops and the next startup retries.
  const claimOnce = async (accountId: string): Promise<"claimed" | "retry" | "done"> => {
    // Travel is a CN-only personal-account feature; runTravelAll applies the
    // same policy, so hardcoding "cn" here cannot diverge from departure.
    const auth = await deps.fresh("cn", accountId)
    const st = await travelStatus(auth)
    if (st.state === "arrived") {
      // Without a record_id the claim endpoint rejects with 403 and drops the
      // timer; treat it as done and let the next startup reconcile.
      if (st.recordId <= 0) return "done"
      await claim(auth, st.recordId)
      deps.onChange?.()
      return "claimed"
    }
    if (st.state === "traveling") return "retry"
    return "done"
  }

  const scheduler = createTravelScheduler({
    claimOnce,
    timer: deps.timer,
    now: deps.now,
    log: deps.log,
  })

  const run = async (): Promise<void> => {
    await runTravelAll({
      accounts: deps.accounts,
      fresh: deps.fresh,
      buddyInfo: deps.buddyInfo ?? ((auth: SiteAuth) => getBuddyInfo({ auth })),
      travelStatus,
      depart: deps.depart ?? ((auth: SiteAuth, locationId: number) => departTravel({ auth, locationId })),
      claim,
      isTravelled: (accountId: string, date: string) => isTravelled(readTravelRecord(), accountId, date),
      mark: markTravelled,
      now,
      log: deps.log,
      onChange: deps.onChange,
      onArriving: (event) =>
        scheduler.schedule(event.accountId, event.arriveAt, event.serverNow, event.durationHours),
    })
  }

  return {
    run,
    cancel: () => scheduler.cancel(),
  }
}
