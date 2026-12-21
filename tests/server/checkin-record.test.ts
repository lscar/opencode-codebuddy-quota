import { describe, expect, it } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { isChecked, localDate, markChecked, readRecord } from "../../src/server/checkin-record"

describe("localDate", () => {
  it("formats the local calendar day, not UTC", () => {
    const at = new Date(2026, 11, 7, 0, 30).getTime()
    expect(localDate(at)).toBe("2026-12-07")
  })

  it("zero-pads month and day", () => {
    expect(localDate(new Date(2026, 0, 5, 12).getTime())).toBe("2026-01-05")
  })
})

describe("record file", () => {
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
    expect(readRecord({ path: "x.json", readFile: () => { throw new Error("ENOENT") } })).toEqual({})
    expect(readRecord({ path: "x.json", readFile: () => "{not json" })).toEqual({})
    expect(readRecord({ path: "x.json", readFile: () => '["a"]' })).toEqual({})
  })

  it("drops entries whose value is not a string", () => {
    expect(readRecord({ path: "x.json", readFile: () => '{"cn:u1":123,"cn:u2":"2026-12-07"}' }))
      .toEqual({ "cn:u2": "2026-12-07" })
  })

  it("writes one account's date and reads it back", () => {
    const d = deps("{}")
    markChecked("cn:u1", "2026-12-07", d)
    expect(JSON.parse(d.text())).toEqual({ "cn:u1": "2026-12-07" })
    expect(isChecked(readRecord(d), "cn:u1", "2026-12-07")).toBe(true)
  })

  it("keeps two accounts of the same site independent", () => {
    const d = deps("{}")
    markChecked("cn:u1", "2026-12-07", d)
    expect(isChecked(readRecord(d), "cn:u2", "2026-12-07")).toBe(false)
  })

  it("a record from yesterday does not count", () => {
    const d = deps('{"cn:u1":"2026-12-06"}')
    expect(isChecked(readRecord(d), "cn:u1", "2026-12-07")).toBe(false)
  })

  it("writing a second account keeps the first", () => {
    const d = deps("{}")
    markChecked("cn:u1", "2026-12-07", d)
    markChecked("cn:u2", "2026-12-07", d)
    expect(JSON.parse(d.text())).toEqual({ "cn:u1": "2026-12-07", "cn:u2": "2026-12-07" })
  })

  it("stores the record under the checkin section of the combined file and keeps settings", () => {
    const dir = mkdtempSync(join(tmpdir(), "codebuddy-quota-"))
    try {
      const file = join(dir, "codebuddy-quota.json")
      writeFileSync(file, JSON.stringify({ refresh_minutes: 15, auth: { selected: "cn" } }))
      markChecked("cn:u1", "2026-12-07", { dir })
      const parsed = JSON.parse(readFileSync(file, "utf8"))
      expect(parsed.refresh_minutes).toBe(15)
      expect(parsed.auth).toEqual({ selected: "cn" })
      expect(parsed.checkin).toEqual({ "cn:u1": "2026-12-07" })
      expect(isChecked(readRecord({ dir }), "cn:u1", "2026-12-07")).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("reads the checkin section from a combined file", () => {
    const raw = JSON.stringify({ refresh_minutes: 15, checkin: { "cn:u1": "2026-12-07" } })
    expect(readRecord({ readFile: () => raw })).toEqual({ "cn:u1": "2026-12-07" })
  })

  it("falls back to the legacy record file and removes it after a write", () => {
    const dir = mkdtempSync(join(tmpdir(), "codebuddy-quota-"))
    try {
      const file = join(dir, "codebuddy-quota.json")
      const legacy = join(dir, "codebuddy-quota-checkin.json")
      writeFileSync(file, JSON.stringify({ refresh_minutes: 15 }))
      writeFileSync(legacy, JSON.stringify({ "cn:u1": "2026-12-07" }))
      expect(isChecked(readRecord({ dir }), "cn:u1", "2026-12-07")).toBe(true)
      markChecked("cn:u2", "2026-12-07", { dir })
      const parsed = JSON.parse(readFileSync(file, "utf8"))
      expect(parsed.checkin).toEqual({ "cn:u1": "2026-12-07", "cn:u2": "2026-12-07" })
      expect(existsSync(legacy)).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("does not overwrite a malformed combined file", () => {
    const dir = mkdtempSync(join(tmpdir(), "codebuddy-quota-"))
    try {
      const file = join(dir, "codebuddy-quota.json")
      writeFileSync(file, "{ bad")
      expect(() => markChecked("cn:u1", "2026-12-07", { dir })).toThrow()
      expect(readFileSync(file, "utf8")).toBe("{ bad")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
