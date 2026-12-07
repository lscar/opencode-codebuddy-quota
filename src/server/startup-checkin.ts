import { localDate } from "./checkin-record"
import type { CheckinSource } from "./checkin-source"

/**
 * One delayed check per plugin startup — no recurring timer. A desktop plugin
 * is not a daemon: if OpenCode is closed, the day simply passes without a claim.
 */
export const STARTUP_CHECKIN_DELAY_MS = 5 * 60_000

export interface StartupCheckinDeps {
  enabled: () => boolean
  currentCnAccount: () => { id: string } | null
  checkin: Pick<CheckinSource, "claim">
  record: () => { isChecked(accountId: string, date: string): boolean }
  mark: (accountId: string, date: string) => void
  now: () => number
  log: (message: string) => void
  timer?: { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(id: unknown): void }
  /** Called after a successful claim so the GUI can re-read the new state. */
  onChange?: () => void
}

export interface StartupCheckin {
  run(): Promise<void>
  cancel(): void
}

export function scheduleStartupCheckin(deps: StartupCheckinDeps): StartupCheckin {
  const timer: { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(id: unknown): void } =
    deps.timer ?? globalThis
  let handle: unknown = null

  const run = async (): Promise<void> => {
    const auth = deps.currentCnAccount()
    if (!auth) return
    const date = localDate(deps.now())
    if (deps.record().isChecked(auth.id, date)) return
    try {
      const result = await deps.checkin.claim("cn")
      if (!result.ok) {
        deps.log("国内站签到活动未开启或已过期，跳过")
        return
      }
      deps.mark(auth.id, date)
      deps.onChange?.()
    } catch (error) {
      deps.log(`国内站签到失败: ${String((error as Error)?.message ?? error)}`)
    }
  }

  if (deps.enabled()) {
    handle = timer.setTimeout(() => { void run() }, STARTUP_CHECKIN_DELAY_MS)
  }

  return {
    run,
    cancel() {
      if (handle !== null) timer.clearTimeout(handle)
      handle = null
    },
  }
}
