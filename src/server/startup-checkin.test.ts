import { describe, expect, it } from "bun:test"
import { scheduleStartupCheckin, STARTUP_CHECKIN_DELAY_MS } from "./startup-checkin"
import type { ClaimResult } from "./checkin"

const harness = (opts: {
  enabled?: boolean
  accountId?: string | null
  record?: Record<string, string>
  claim?: () => Promise<ClaimResult>
  onChange?: () => void
  now?: number
} = {}) => {
  const scheduled: Array<{ fn: () => void; ms: number }> = []
  const cancelled: unknown[] = []
  const logs: string[] = []
  const marks: Array<{ id: string; date: string }> = []
  const timer = {
    setTimeout: (fn: () => void, ms: number) => {
      const handle = { id: scheduled.length }
      scheduled.push({ fn, ms })
      return handle
    },
    clearTimeout: (id: unknown) => { cancelled.push(id) },
  }
  const record = { isChecked: (id: string, date: string) => opts.record?.[id] === date }
  const runner = scheduleStartupCheckin({
    enabled: () => opts.enabled ?? true,
    currentCnAccount: () => (opts.accountId ? { id: opts.accountId } : null),
    checkin: { claim: async () => opts.claim ? opts.claim() : { ok: true as const, alreadyCheckedIn: false, credit: 150 } },
    record: () => record,
    mark: (id, date) => { marks.push({ id, date }) },
    now: () => opts.now ?? new Date(2026, 11, 7, 12).getTime(),
    log: (m) => { logs.push(m) },
    timer,
    onChange: opts.onChange,
  })
  return { runner, scheduled, cancelled, logs, marks, record }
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

  it("skips when there is no CN account", async () => {
    const h = harness({ accountId: null })
    await h.runner.run()
    expect(h.marks.length).toBe(0)
  })

  it("skips when today's claim is already recorded", async () => {
    const h = harness({ accountId: "cn:u1", record: { "cn:u1": "2026-12-07" } })
    await h.runner.run()
    expect(h.marks.length).toBe(0)
  })

  it("claims an unchecked-in account and records local date", async () => {
    const h = harness({ accountId: "cn:u1" })
    await h.runner.run()
    expect(h.marks).toEqual([{ id: "cn:u1", date: "2026-12-07" }])
  })

  it("does not record when the activity is unavailable", async () => {
    const h = harness({ accountId: "cn:u1", claim: async () => ({ ok: false as const, unavailable: true }) })
    await h.runner.run()
    expect(h.marks.length).toBe(0)
    expect(h.logs.some((l) => l.includes("未开启"))).toBe(true)
  })

  it("does not record or throw when the claim fails", async () => {
    const h = harness({ accountId: "cn:u1", claim: async () => { throw new Error("boom") } })
    await expect(h.runner.run()).resolves.toBeUndefined()
    expect(h.marks.length).toBe(0)
  })

  it("calls onChange after a successful claim", async () => {
    let changes = 0
    const h = harness({ accountId: "cn:u1", onChange: () => { changes += 1 } })
    await h.runner.run()
    expect(changes).toBe(1)
  })

  it("cancel clears the registered timer", () => {
    const h = harness()
    h.runner.cancel()
    expect(h.cancelled.length).toBe(1)
  })
})
