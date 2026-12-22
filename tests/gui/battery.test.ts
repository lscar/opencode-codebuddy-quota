import { describe, expect, it } from "bun:test"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
const battery = require("../../gui/battery.js") as {
  paceColor: (diff: number | null, timePct: number | null) => string
  remainingPercent: (quota: Record<string, unknown>) => number | null
  clampPct: (value: number | null) => number
}

describe("gui/battery.js (migrated Psychoscript GUI helper)", () => {
  it("computes the remaining percent from remaining/total", () => {
    expect(battery.remainingPercent({ remaining: 50, total: 200 })).toBe(25)
    expect(battery.remainingPercent({ remaining: 0, total: 200 })).toBe(0)
    expect(battery.remainingPercent({ remaining: 300, total: 200 })).toBe(100)
  })

  it("returns null when no reading or total is unavailable", () => {
    expect(battery.remainingPercent(null)).toBeNull()
    expect(battery.remainingPercent({ remaining: null, total: 200 })).toBeNull()
    expect(battery.remainingPercent({ remaining: 10, total: 0 })).toBeNull()
  })

  it("colors by pace: green when ahead, red when over, neutral without data", () => {
    expect(battery.paceColor(10, 40)).toBe("#4ade80")
    expect(battery.paceColor(-10, 40)).toBe("#f87171")
    expect(battery.paceColor(3, 1)).toBe("#4ade80")
    expect(battery.paceColor(null, 40)).toBe("#8b90a0")
  })

  it("always returns a ui.hex-compatible #RRGGBB literal (rgb() throws in the real host)", () => {
    for (const diff of [-4.9, -2.5, -0.1, 0, 0.1, 2.5, 4.9]) {
      expect(battery.paceColor(diff, 40)).toMatch(/^#[0-9a-f]{6}$/)
    }
  })

  it("clamps the fill percentage into 0..100", () => {
    expect(battery.clampPct(null)).toBe(0)
    expect(battery.clampPct(-10)).toBe(0)
    expect(battery.clampPct(150)).toBe(100)
  })
})
