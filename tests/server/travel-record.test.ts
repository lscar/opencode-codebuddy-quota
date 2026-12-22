import { describe, expect, it } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  isClaimedToday,
  isTravelled,
  isTravelledToday,
  markClaimed,
  markTraveling,
  markTravelled,
  readTravelRecord,
} from "../../src/server/travel-record"

describe("travel record", () => {
  const deps = (initial: string) => {
    let text = initial
    return {
      path: "x.json",
      readFile: () => text,
      writeFile: (_p: string, c: string) => { text = c },
      text: () => text,
    }
  }

  it("treats a missing or broken file as an empty record", () => {
    expect(readTravelRecord({ path: "x.json", readFile: () => { throw new Error("ENOENT") } })).toEqual({})
    expect(readTravelRecord({ path: "x.json", readFile: () => "{not json" })).toEqual({})
    expect(readTravelRecord({ path: "x.json", readFile: () => '["a"]' })).toEqual({})
  })

  it("does not mistake a settings-only flat object for a travel record", () => {
    expect(readTravelRecord({ path: "x.json", readFile: () => '{"refresh_minutes":10}' })).toEqual({})
    expect(readTravelRecord({ path: "x.json", readFile: () => '{"auto_checkin":true}' })).toEqual({})
  })

  it("writes one account's date and reads it back", () => {
    const d = deps("{}")
    markTravelled("cn:u1", "2026-12-07", d)
    expect(JSON.parse(d.text())).toEqual({ "cn:u1": "2026-12-07" })
    expect(isTravelled(readTravelRecord(d), "cn:u1", "2026-12-07")).toBe(true)
  })

  it("keeps two accounts of the same site independent", () => {
    const d = deps("{}")
    markTravelled("cn:u1", "2026-12-07", d)
    expect(isTravelled(readTravelRecord(d), "cn:u2", "2026-12-07")).toBe(false)
  })

  it("a record from yesterday does not count", () => {
    const d = deps('{"cn:u1":"2026-12-06"}')
    expect(isTravelled(readTravelRecord(d), "cn:u1", "2026-12-07")).toBe(false)
  })

  it("writing a second account keeps the first", () => {
    const d = deps("{}")
    markTravelled("cn:u1", "2026-12-07", d)
    markTravelled("cn:u2", "2026-12-07", d)
    expect(JSON.parse(d.text())).toEqual({ "cn:u1": "2026-12-07", "cn:u2": "2026-12-07" })
  })

  it("stores the record under the travel section of the combined file and keeps settings", () => {
    const dir = mkdtempSync(join(tmpdir(), "codebuddy-quota-"))
    try {
      const file = join(dir, "codebuddy-quota.json")
      writeFileSync(file, JSON.stringify({ refresh_minutes: 15, auth: { selected: "cn" } }))
      markTravelled("cn:u1", "2026-12-07", { dir })
      const parsed = JSON.parse(readFileSync(file, "utf8"))
      expect(parsed.refresh_minutes).toBe(15)
      expect(parsed.auth).toEqual({ selected: "cn" })
      expect(parsed.travel).toEqual({ "cn:u1": "2026-12-07" })
      expect(isTravelled(readTravelRecord({ dir }), "cn:u1", "2026-12-07")).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("reads the travel section from a combined file", () => {
    const raw = JSON.stringify({ refresh_minutes: 15, travel: { "cn:u1": "2026-12-07" } })
    expect(readTravelRecord({ readFile: () => raw })).toEqual({ "cn:u1": "2026-12-07" })
  })

  it("drops entries whose value is not a string from the travel section", () => {
    const raw = JSON.stringify({ travel: { "cn:u1": 123, "cn:u2": "2026-12-07" } })
    expect(readTravelRecord({ readFile: () => raw })).toEqual({ "cn:u2": "2026-12-07" })
  })

  it("does not overwrite a malformed combined file", () => {
    const dir = mkdtempSync(join(tmpdir(), "codebuddy-quota-"))
    try {
      const file = join(dir, "codebuddy-quota.json")
      writeFileSync(file, "{ bad")
      expect(() => markTravelled("cn:u1", "2026-12-07", { dir })).toThrow()
      expect(readFileSync(file, "utf8")).toBe("{ bad")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("isClaimedToday is true only for a claimed entry on that date", () => {
    const r = { "cn:u1": { date: "2026-12-21", state: "claimed" as const } }
    expect(isClaimedToday(r, "cn:u1", "2026-12-21")).toBe(true)
    expect(isClaimedToday(r, "cn:u1", "2026-12-22")).toBe(false)
    expect(isClaimedToday({ "cn:u1": "2026-12-21" }, "cn:u1", "2026-12-21")).toBe(false)
  })

  it("isTravelledToday accepts both the legacy string and any structured entry", () => {
    expect(isTravelledToday({ "cn:u1": "2026-12-21" }, "cn:u1", "2026-12-21")).toBe(true)
    expect(isTravelledToday(
      { "cn:u1": { date: "2026-12-21", state: "traveling" } }, "cn:u1", "2026-12-21",
    )).toBe(true)
  })

  it("markClaimed writes a structured claimed entry and keeps other accounts", () => {
    const d = deps("{}")
    markClaimed("cn:u1", "2026-12-21", { recordId: 42 }, d)
    markClaimed("cn:u2", "2026-12-21", {}, d)
    const parsed = JSON.parse(d.text())
    expect(parsed["cn:u1"]).toEqual({ date: "2026-12-21", state: "claimed", recordId: 42 })
    expect(parsed["cn:u2"].state).toBe("claimed")
  })

  it("markTraveling writes a structured traveling entry with arriveAt", () => {
    const d = deps("{}")
    markTraveling("cn:u1", "2026-12-21", { arriveAt: 5000 }, d)
    expect(JSON.parse(d.text())["cn:u1"]).toEqual({
      date: "2026-12-21", state: "traveling", arriveAt: 5000,
    })
  })

  it("readTravelRecord keeps structured entries and ignores dirty objects", () => {
    const raw = JSON.stringify({ travel: {
      "cn:ok": { date: "2026-12-21", state: "claimed" },
      "cn:bad": { nope: 1 },
      "cn:legacy": "2026-12-21",
    } })
    expect(readTravelRecord({ readFile: () => raw })).toEqual({
      "cn:ok": { date: "2026-12-21", state: "claimed" },
      "cn:legacy": "2026-12-21",
    })
  })
})
