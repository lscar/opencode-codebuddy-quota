import { describe, expect, it } from "bun:test"
import {
  MAX_ARRIVE_DELAY_MS,
  MAX_RETRIES,
  RETRY_DELAY_MS,
  SCHEDULE_EPSILON_MS,
  createTravelScheduler,
  type TravelSchedulerDeps,
} from "../../src/server/travel-schedule"

const NOW = new Date(2026, 11, 21, 12).getTime()
const HOUR = 60 * 60 * 1000

type Outcome = "claimed" | "retry" | "done"

interface Scheduled {
  fn: () => void
  ms: number
  handle: { id: number }
  cleared: boolean
}

function harness(opts: { outcome?: (accountId: string) => Outcome | Promise<Outcome>; now?: number } = {}) {
  const scheduled: Scheduled[] = []
  const calls: string[] = []
  const logs: string[] = []
  let now = opts.now ?? NOW
  const timer = {
    setTimeout: (fn: () => void, ms: number) => {
      const handle = { id: scheduled.length }
      scheduled.push({ fn, ms, handle, cleared: false })
      return handle
    },
    clearTimeout: (id: unknown) => {
      const entry = scheduled.find((s) => s.handle === id)
      if (entry) entry.cleared = true
    },
  }
  const deps: TravelSchedulerDeps = {
    claimOnce: async (accountId) => {
      calls.push(accountId)
      const outcome = opts.outcome?.(accountId) ?? "done"
      return await outcome
    },
    timer,
    now: () => now,
    log: (m: string) => { logs.push(m) },
  }
  const scheduler = createTravelScheduler(deps)
  const setNow = (value: number) => { now = value }
  /** Fire the newest live timer, as a real event loop would when it comes due. */
  const fireNewest = async () => {
    const entry = [...scheduled].reverse().find((s) => !s.cleared)
    if (!entry) throw new Error("no live timer")
    entry.cleared = true
    entry.fn()
    // Let fire()'s async continuation (claimOnce + possible re-schedule) settle.
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  }
  return { scheduler, scheduled, calls, logs, setNow, fireNewest }
}

describe("createTravelScheduler", () => {
  it("schedules a one-shot delay = arriveAt - now, and claimOnce returning 'done' clears the timer", async () => {
    const h = harness({ outcome: () => "done" })
    h.scheduler.schedule("cn:A", NOW + 2 * HOUR)

    expect(h.scheduled.length).toBe(1)
    expect(h.scheduled[0].ms).toBe(2 * HOUR)
    expect(h.scheduler.pending()).toEqual(["cn:A"])

    await h.fireNewest()

    expect(h.calls).toEqual(["cn:A"])
    expect(h.scheduler.pending()).toEqual([])
    expect(h.scheduled.length).toBe(1)
  })

  it("does not schedule when arriveAt is missing, in the past, or more than 24h away", () => {
    const h = harness()
    h.scheduler.schedule("missing", Number.NaN)
    h.scheduler.schedule("zero", 0)
    h.scheduler.schedule("negative", -1)
    h.scheduler.schedule("equal", NOW)
    h.scheduler.schedule("past", NOW - HOUR)
    h.scheduler.schedule("too-far", NOW + MAX_ARRIVE_DELAY_MS + 1)

    expect(h.scheduled).toEqual([])
    expect(h.scheduler.pending()).toEqual([])
  })

  it("derives the arrival delay from durationHours when arriveAt is missing", () => {
    const h = harness()
    h.scheduler.schedule("cn:A", 0, NOW, 2)

    expect(h.scheduled.length).toBe(1)
    expect(h.scheduled[0].ms).toBe(2 * HOUR)
    expect(h.scheduler.pending()).toEqual(["cn:A"])
  })

  it("does not schedule when arriveAt is missing and durationHours or serverNow is unusable", () => {
    const h = harness()
    h.scheduler.schedule("no-duration", 0, NOW, 0)
    h.scheduler.schedule("no-server-now", 0, 0, 2)
    h.scheduler.schedule("bad-duration", Number.NaN, NOW, -1)

    expect(h.scheduled).toEqual([])
    expect(h.scheduler.pending()).toEqual([])
  })

  it("schedules at most MAX_ARRIVE_DELAY_MS into the future", () => {
    const h = harness()
    h.scheduler.schedule("edge", NOW + MAX_ARRIVE_DELAY_MS)
    h.scheduler.schedule("just-over", NOW + MAX_ARRIVE_DELAY_MS + 1)

    expect(h.scheduled.map((s) => s.ms)).toEqual([MAX_ARRIVE_DELAY_MS])
    expect(h.scheduler.pending()).toEqual(["edge"])
  })

  it("re-schedules RETRY_DELAY_MS when claimOnce returns 'retry', at most MAX_RETRIES re-schedules", async () => {
    const h = harness({ outcome: () => "retry" })
    h.scheduler.schedule("cn:A", NOW + 1000)
    expect(h.scheduled.length).toBe(1)

    // Initial fire + MAX_RETRIES re-schedules = MAX_RETRIES + 1 scheduled callbacks.
    for (let i = 0; i < MAX_RETRIES; i += 1) {
      h.setNow(NOW + (i + 1) * RETRY_DELAY_MS)
      await h.fireNewest()
      expect(h.scheduled.length).toBe(i + 2)
      expect(h.scheduled[h.scheduled.length - 1].ms).toBe(RETRY_DELAY_MS)
    }

    // The (MAX_RETRIES + 1)-th fire must not re-schedule.
    h.setNow(NOW + (MAX_RETRIES + 1) * RETRY_DELAY_MS)
    await h.fireNewest()

    expect(h.scheduled.length).toBe(MAX_RETRIES + 1)
    expect(h.calls.length).toBe(MAX_RETRIES + 1)
    expect(h.scheduler.pending()).toEqual([])
  })

  it("is idempotent when the target arrival time is unchanged", () => {
    const h = harness()
    h.scheduler.schedule("cn:A", NOW + HOUR)
    h.scheduler.schedule("cn:A", NOW + HOUR)
    h.scheduler.schedule("cn:A", NOW + HOUR + SCHEDULE_EPSILON_MS - 1)

    expect(h.scheduled.length).toBe(1)
    expect(h.scheduled[0].cleared).toBe(false)
    expect(h.scheduler.pending()).toEqual(["cn:A"])
  })

  it("replaces the timer when the target arrival time changes", () => {
    const h = harness()
    h.scheduler.schedule("cn:A", NOW + HOUR)
    h.scheduler.schedule("cn:A", NOW + HOUR + SCHEDULE_EPSILON_MS + 1)

    expect(h.scheduled.length).toBe(2)
    expect(h.scheduled[0].cleared).toBe(true)
    expect(h.scheduled[1].cleared).toBe(false)
    expect(h.scheduled[1].ms).toBe(HOUR + SCHEDULE_EPSILON_MS + 1)
    expect(h.scheduler.pending()).toEqual(["cn:A"])
  })

  it("replaces an earlier timer for the same account (no duplicates)", () => {
    const h = harness()
    h.scheduler.schedule("cn:A", NOW + HOUR)
    h.scheduler.schedule("cn:A", NOW + 2 * HOUR)

    expect(h.scheduled.length).toBe(2)
    expect(h.scheduled[0].cleared).toBe(true)
    expect(h.scheduled[1].cleared).toBe(false)
    expect(h.scheduler.pending()).toEqual(["cn:A"])
  })

  it("cancel() clears a specific account's timer; cancel() without args clears all", () => {
    const h = harness()
    h.scheduler.schedule("cn:A", NOW + HOUR)
    h.scheduler.schedule("cn:B", NOW + HOUR)
    h.scheduler.schedule("cn:C", NOW + HOUR)

    h.scheduler.cancel("cn:A")
    expect(h.scheduler.pending()).toEqual(["cn:B", "cn:C"])

    h.scheduler.cancel()
    expect(h.scheduler.pending()).toEqual([])
    expect(h.scheduled.every((s) => s.cleared)).toBe(true)
  })

  it("cancel() also resets the retry counter for that account", async () => {
    const h = harness({ outcome: () => "retry" })
    h.scheduler.schedule("cn:A", NOW + 1000)
    await h.fireNewest()
    expect(h.scheduled.length).toBe(2)

    // Cancelling drops the pending retry and the budget already spent.
    h.scheduler.cancel("cn:A")
    expect(h.scheduler.pending()).toEqual([])

    // A fresh schedule gets the full retry budget again.
    h.scheduler.schedule("cn:A", NOW + 2 * RETRY_DELAY_MS)
    for (let i = 0; i < MAX_RETRIES; i += 1) {
      h.setNow(NOW + (i + 2) * RETRY_DELAY_MS)
      await h.fireNewest()
    }
    expect(h.scheduled.length).toBe(2 + 1 + MAX_RETRIES)
  })

  it("dispatch after cancel does not invoke claimOnce", async () => {
    const h = harness()
    h.scheduler.schedule("cn:A", NOW + 1000)
    h.scheduler.cancel("cn:A")
    h.setNow(NOW + 1000)
    // Drive any live timer (there should be none); a real runtime never calls a cleared timer.
    const live = h.scheduled.find((s) => !s.cleared)
    expect(live).toBeUndefined()
    expect(h.calls).toEqual([])
    expect(h.scheduler.pending()).toEqual([])
  })

  it("logs and stops retrying when claimOnce throws", async () => {
    const h = harness({
      outcome: () => { throw new Error("network down") },
    })
    h.scheduler.schedule("cn:A", NOW + 1000)
    await h.fireNewest()

    expect(h.calls).toEqual(["cn:A"])
    expect(h.logs.some((l) => l.includes("cn:A") && l.includes("network down"))).toBe(true)
    expect(h.scheduler.pending()).toEqual([])
    expect(h.scheduled.length).toBe(1)
  })
})
