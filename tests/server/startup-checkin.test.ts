import { describe, expect, it } from "bun:test"
import { scheduleStartupCheckin, STARTUP_CHECKIN_DELAY_MS } from "../../src/server/startup-checkin"

const harness = (opts: { enabled?: boolean; check?: () => Promise<void> } = {}) => {
  const scheduled: Array<{ fn: () => void; ms: number }> = []
  const cancelled: unknown[] = []
  let checks = 0
  const timer = {
    setTimeout: (fn: () => void, ms: number) => {
      const handle = { id: scheduled.length }
      scheduled.push({ fn, ms })
      return handle
    },
    clearTimeout: (id: unknown) => { cancelled.push(id) },
  }
  const runner = scheduleStartupCheckin({
    enabled: () => opts.enabled ?? true,
    check: async () => {
      checks += 1
      if (opts.check) await opts.check()
    },
    timer,
  })
  return { runner, scheduled, cancelled, checks: () => checks }
}

describe("scheduleStartupCheckin", () => {
  it("registers a single 5-minute delayed callback when enabled", () => {
    const h = harness()
    expect(STARTUP_CHECKIN_DELAY_MS).toBe(300_000)
    expect(h.scheduled.length).toBe(1)
    expect(h.scheduled[0].ms).toBe(300_000)
  })

  it("does not register when disabled", () => {
    expect(harness({ enabled: false }).scheduled.length).toBe(0)
  })

  it("run() invokes the injected check", async () => {
    const h = harness()
    await h.runner.run()
    expect(h.checks()).toBe(1)
  })

  it("cancel clears the registered timer", () => {
    const h = harness()
    h.runner.cancel()
    expect(h.cancelled.length).toBe(1)
  })
})
