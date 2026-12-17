import type { Site } from "../shared"
import type { ClaimResult, CheckinStatus } from "./checkin"
import { localDate } from "./checkin-record"
import type { SiteAuth } from "./login"

export interface AccountRef {
  site: Site
  auth: SiteAuth
}

export interface CheckinAllDeps {
  accounts: () => AccountRef[]
  /** Return a usable credential for a (possibly non-active) account. */
  fresh: (site: Site, accountId: string) => Promise<SiteAuth>
  status: (auth: SiteAuth) => Promise<CheckinStatus>
  claim: (auth: SiteAuth) => Promise<ClaimResult>
  isChecked: (accountId: string, date: string) => boolean
  mark: (accountId: string, date: string) => void
  now: () => number
  log: (message: string) => void
  onChange?: () => void
}

/**
 * Claim the daily check-in for every account, not just the active one: a site
 * can hold several accounts and only some have an open activity. Each account
 * is independent — a stale token or a failed claim must not block the rest.
 */
export async function claimAllAccounts(deps: CheckinAllDeps): Promise<void> {
  const date = localDate(deps.now())
  let changed = false

  for (const { site, auth } of deps.accounts()) {
    if (deps.isChecked(auth.id, date)) continue
    try {
      const freshAuth = await deps.fresh(site, auth.id)
      const status = await deps.status(freshAuth)
      if (!status.active) continue
      // Upstream already recorded today (e.g. claimed from the CLI): record it
      // locally so we stop asking, but do not send a second claim.
      if (status.checkedInToday) {
        deps.mark(auth.id, date)
        continue
      }
      const result = await deps.claim(freshAuth)
      if (result.ok) {
        deps.mark(auth.id, date)
        changed = true
        deps.log(`签到成功 [${auth.id}] +${result.credit} 积分`)
      }
    } catch (error) {
      deps.log(`签到失败 [${auth.id}]: ${String((error as Error)?.message ?? error)}`)
    }
  }

  if (changed) deps.onChange?.()
}
