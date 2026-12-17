/**
 * One delayed check per plugin startup — no recurring timer. The concrete work
 * (which accounts to check-in) is injected so this module only owns the
 * "once, five minutes after startup, if enabled" scheduling policy.
 */
export const STARTUP_CHECKIN_DELAY_MS = 5 * 60_000

export interface StartupCheckinDeps {
  enabled: () => boolean
  check: () => Promise<void>
  timer?: { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(id: unknown): void }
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
    await deps.check()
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
