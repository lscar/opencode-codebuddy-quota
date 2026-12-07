import { describe, expect, it } from "bun:test"
import { isChecked, localDate, markChecked, readRecord } from "./checkin-record"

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
})
