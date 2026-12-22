/**
 * In-session arrival watcher for cat travel: one cancellable timer per account,
 * set to `arrive_at - now` so the plugin can claim in the same OpenCode session
 * instead of waiting for the next startup.
 */
export const MAX_ARRIVE_DELAY_MS = 24 * 60 * 60 * 1000
export const RETRY_DELAY_MS = 5 * 60 * 1000
export const MAX_RETRIES = 24
/** Two arrivals this close apart are the same trip; avoid rebuilding the timer. */
export const SCHEDULE_EPSILON_MS = 1000

export interface TravelSchedulerDeps {
  claimOnce: (accountId: string) => Promise<"claimed" | "retry" | "done">
  timer?: { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(id: unknown): void }
  now?: () => number
  log?: (m: string) => void
}

export interface TravelScheduler {
  schedule(accountId: string, arriveAtMs: number, serverNowMs?: number, durationHours?: number): void
  cancel(accountId?: string): void
  pending(): string[]
}

export function createTravelScheduler(deps: TravelSchedulerDeps): TravelScheduler {
  const timer: NonNullable<TravelSchedulerDeps["timer"]> = deps.timer ?? globalThis
  const now = deps.now ?? Date.now
  const timers = new Map<string, unknown>()
  const targets = new Map<string, number>()
  const retries = new Map<string, number>()

  const clearTimer = (accountId: string | undefined): void => {
    if (accountId === undefined) {
      for (const handle of timers.values()) timer.clearTimeout(handle)
      timers.clear()
      targets.clear()
      return
    }
    const handle = timers.get(accountId)
    if (handle !== undefined) timer.clearTimeout(handle)
    timers.delete(accountId)
    targets.delete(accountId)
  }

  const cancel = (accountId?: string): void => {
    clearTimer(accountId)
    if (accountId === undefined) retries.clear()
    else retries.delete(accountId)
  }

  const schedule = (
    accountId: string,
    arriveAtMs: number,
    serverNowMs?: number,
    durationHours?: number,
  ): void => {
    let targetMs = arriveAtMs
    // Fall back to server_now + duration_hours when arrive_at is missing, per
    // the design's delay rule; derive from the server clock to avoid skew.
    if ((!Number.isFinite(targetMs) || targetMs <= 0) &&
        Number.isFinite(serverNowMs) && (serverNowMs ?? 0) > 0 &&
        Number.isFinite(durationHours) && (durationHours ?? 0) > 0) {
      targetMs = (serverNowMs ?? 0) + (durationHours ?? 0) * 3_600_000
    }
    const current = targets.get(accountId)
    // The same arrival from another startup/config reload must not restart the
    // countdown; only a genuinely new arrival time replaces the live timer.
    if (current !== undefined && Math.abs(current - targetMs) <= SCHEDULE_EPSILON_MS) return
    const delay = targetMs - now()
    // A missing (0/NaN), already-due or absurdly distant arrival is left to the
    // next startup boundary instead of arming a bogus long timer.
    if (!Number.isFinite(targetMs) || targetMs <= 0 || delay <= 0 || delay > MAX_ARRIVE_DELAY_MS) return
    // Replace any earlier timer for this account, but keep the retry budget:
    // retry re-schedules go through here and must not reset their own counter.
    clearTimer(accountId)
    const handle: unknown = timer.setTimeout(() => { void fire(accountId, handle) }, delay)
    timers.set(accountId, handle)
    targets.set(accountId, targetMs)
  }

  const fire = async (accountId: string, handle: unknown): Promise<void> => {
    // A timer that was cancelled or replaced by a newer schedule must be inert
    // even if its callback still runs (some timer shims dispatch late).
    if (timers.get(accountId) !== handle) return
    timers.delete(accountId)
    targets.delete(accountId)
    let outcome: "claimed" | "retry" | "done"
    try {
      outcome = await deps.claimOnce(accountId)
    } catch (error) {
      // A failed claim (network, auth) must not loop; the next startup retries.
      deps.log?.(`到达后领取失败 [${accountId}]: ${String((error as Error)?.message ?? error)}`)
      retries.delete(accountId)
      return
    }
    if (outcome === "retry") {
      const used = retries.get(accountId) ?? 0
      if (used < MAX_RETRIES) {
        retries.set(accountId, used + 1)
        schedule(accountId, now() + RETRY_DELAY_MS)
      } else {
        retries.delete(accountId)
      }
      return
    }
    retries.delete(accountId)
  }

  return {
    schedule,
    cancel,
    pending: () => [...timers.keys()],
  }
}
