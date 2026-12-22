import type { Site } from "../shared"
import type { AccountRef } from "./checkin-all"
import { localDate } from "./checkin-record"
import type { SiteAuth } from "./login"
import { isTravelBusinessReject, type BuddyInfoResult, type TravelStatusInfo } from "./travel"

/** Location 1 is the café; all four locations have identical duration and reward. */
export const TRAVEL_LOCATION_ID = 1

export interface TravelArrivingEvent {
  accountId: string
  site: Site
  arriveAt: number
  serverNow: number
  durationHours: number
}

export interface TravelAllDeps {
  accounts: () => AccountRef[]
  /** Return a usable credential for a (possibly non-active) account. */
  fresh: (site: Site, accountId: string) => Promise<SiteAuth>
  buddyInfo: (auth: SiteAuth) => Promise<BuddyInfoResult>
  travelStatus: (auth: SiteAuth) => Promise<TravelStatusInfo>
  depart: (auth: SiteAuth, locationId: number) => Promise<void>
  claim: (auth: SiteAuth, recordId: number) => Promise<{ credit: number }>
  isTravelled: (accountId: string, date: string) => boolean
  mark: (accountId: string, date: string) => void
  now: () => number
  log: (message: string) => void
  onArriving?: (event: TravelArrivingEvent) => void
  onChange?: () => void
}

export type TravelOutcome = { accountId: string; action: "depart" | "claim" | "skip"; note: string }

/**
 * Advance cat travel by one action per account, following the server's live
 * state rather than local flags: `arrived` claims, `idle` departs (unless the
 * day's departure is already recorded or the server reports the daily limit),
 * `traveling` only schedules the arrival watcher. Enterprise and intl accounts
 * have no buddy travel at all and are never sent a request.
 */
export async function runTravelAll(deps: TravelAllDeps): Promise<TravelOutcome[]> {
  const date = localDate(deps.now())
  const outcomes: TravelOutcome[] = []
  let changed = false
  const skip = (accountId: string, note: string) => outcomes.push({ accountId, action: "skip", note })

  for (const { site, auth } of deps.accounts()) {
    if (site !== "cn" || auth.enterpriseId) continue
    try {
      const freshAuth = await deps.fresh(site, auth.id)
      const buddy = await deps.buddyInfo(freshAuth)
      if (!buddy.hasBuddy) {
        skip(auth.id, "未领养猫猫")
        continue
      }
      const st = await deps.travelStatus(freshAuth)
      switch (st.state) {
        case "arrived":
          if (st.recordId > 0) {
            try {
              const r = await deps.claim(freshAuth, st.recordId)
              deps.log(`旅行礼包领取成功 [${auth.id}] +${r.credit} 积分`)
              outcomes.push({ accountId: auth.id, action: "claim", note: `record ${st.recordId}` })
              changed = true
            } catch (error) {
              // 400/403 "no unclaimed travel" is the server's normal answer when
              // another device already claimed; it is a skip, not a failure.
              if (isTravelBusinessReject(error)) {
                skip(auth.id, "服务端无待领取的旅行")
                break
              }
              throw error
            }
          } else {
            skip(auth.id, "缺少 record_id")
          }
          break
        case "idle":
          if (deps.isTravelled(auth.id, date)) {
            skip(auth.id, "今日已派出")
            break
          }
          if (st.dailyLimitReached) {
            skip(auth.id, "今日已达上限")
            break
          }
          await deps.depart(freshAuth, TRAVEL_LOCATION_ID)
          deps.mark(auth.id, date)
          deps.log(`猫猫旅行已派出 [${auth.id}]`)
          outcomes.push({ accountId: auth.id, action: "depart", note: `location ${TRAVEL_LOCATION_ID}` })
          changed = true
          // The pre-depart status has no arrival time; re-read it so the timer
          // can be armed in this session instead of waiting for next startup.
          const post = await deps.travelStatus(freshAuth)
          deps.onArriving?.({
            accountId: auth.id, site,
            arriveAt: post.arriveAt, serverNow: post.serverNow, durationHours: post.durationHours,
          })
          break
        case "traveling":
          deps.onArriving?.({
            accountId: auth.id, site, arriveAt: st.arriveAt, serverNow: st.serverNow, durationHours: st.durationHours,
          })
          skip(auth.id, "旅行中")
          break
        default:
          skip(auth.id, `未知状态 ${st.state}`)
      }
    } catch (error) {
      deps.log(`猫猫旅行失败 [${auth.id}]: ${String((error as Error)?.message ?? error)}`)
      skip(auth.id, "出错")
    }
  }

  if (changed) deps.onChange?.()
  return outcomes
}
