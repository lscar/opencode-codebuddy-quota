import { describe, expect, it } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createRateLimitStore, parseUnlockAt } from "./rate-limit-store"

describe("parseUnlockAt", () => {
  it("parses retry-after as integer seconds", () => {
    expect(parseUnlockAt("120", "rate limited", 1000)).toBe(121000)
  })

  it("parses a Chinese relative-time phrase from the message", () => {
    expect(parseUnlockAt(null, "请在 180 秒后重试", 1000)).toBe(181000)
  })

  it("parses an English relative-time phrase from the message", () => {
    expect(parseUnlockAt(null, "try again in 2m", 1000)).toBe(121000)
  })

  it("parses retry-after as an HTTP date", () => {
    const date = "Wed, 21 Oct 2026 07:28:00 GMT"
    expect(parseUnlockAt(date, "", 1000)).toBe(Date.parse(date))
  })

  it("returns null when no time can be parsed", () => {
    expect(parseUnlockAt(null, "rate limit exceeded", 1000)).toBeNull()
  })

  it("parses an absolute UTC+8 reset time from the upstream message", () => {
    const msg =
      "usage exceeds frequency limit, but don't worry, your usage will reset at 2026-12-03 14:38:30 UTC+8, alternatively, you can switch to the other models to continue using it."
    expect(parseUnlockAt(null, msg, 1000)).toBe(Date.parse("2026-12-03T14:38:30+08:00"))
  })

  it("parses an absolute reset time with a negative offset", () => {
    expect(parseUnlockAt(null, "reset at 2026-12-03 14:38:30 UTC-5", 1000)).toBe(
      Date.parse("2026-12-03T14:38:30-05:00"),
    )
  })

  it("parses an absolute reset time with UTC+0", () => {
    expect(parseUnlockAt(null, "your usage will reset at 2026-12-03 06:38:30 UTC+0", 1000)).toBe(
      Date.parse("2026-12-03T06:38:30Z"),
    )
  })

  it("prefers retry-after over an absolute time in the message", () => {
    expect(parseUnlockAt("120", "reset at 2026-12-03 14:38:30 UTC+8", 1000)).toBe(121000)
  })

  it("prefers an absolute time over a relative phrase when both appear", () => {
    const msg = "retry in 5 minutes, your usage will reset at 2026-12-03 14:38:30 UTC+8"
    expect(parseUnlockAt(null, msg, 1000)).toBe(Date.parse("2026-12-03T14:38:30+08:00"))
  })
})

describe("rate-limit store", () => {
  const mk = () => {
    let file = "{}"
    const readFile = () => file
    const writeFile = (_p: string, s: string) => { file = s }
    return createRateLimitStore({ path: "fake.json", readFile, writeFile, now: () => 1000 })
  }

  it("records and lists per (site, model), keeping different models separate", () => {
    const store = mk()
    store.record("intl", "deepseek-v4-pro", { message: "m1", retryAfter: "120", at: 1000 })
    store.record("intl", "kimi-k3", { message: "m2", retryAfter: null, at: 1000 })
    const list = store.list("intl")
    expect(list.length).toBe(2)
    expect(store.list("cn")).toEqual([])
    expect(list.find((e) => e.model === "deepseek-v4-pro")?.message).toBe("m1")
  })

  it("overwrites the same (site, model)", () => {
    const store = mk()
    store.record("intl", "m", { message: "old", retryAfter: null, at: 1000 })
    store.record("intl", "m", { message: "new", retryAfter: null, at: 1000 })
    expect(store.list("intl").length).toBe(1)
    expect(store.list("intl")[0].message).toBe("new")
  })

  it("filters expired entries but keeps unlockAt=null", () => {
    let t = 1000
    let file = "{}"
    const store = createRateLimitStore({
      path: "fake.json",
      readFile: () => file,
      writeFile: (_p, s) => { file = s },
      now: () => t,
    })
    // unlockAt = now-at-record (1000) + 1s = 2000; advance past it to expire.
    store.record("intl", "expired", { message: "x", retryAfter: "1", at: 1000 })
    store.record("intl", "unknown", { message: "y", retryAfter: null, at: 1000 })
    const before = store.list("intl").map((e) => e.model)
    expect(before).toContain("expired")
    expect(before).toContain("unknown")
    t = 3000
    const after = store.list("intl").map((e) => e.model)
    expect(after).not.toContain("expired")
    expect(after).toContain("unknown")
  })

  it("survives a simulated restart (new instance reads the same file)", () => {
    let file = "{}"
    const deps = { path: "fake.json", readFile: () => file, writeFile: (_p: string, s: string) => { file = s }, now: () => 1000 }
    createRateLimitStore(deps).record("cn", "hy4", { message: "persist", retryAfter: null, at: 1000 })
    const after = createRateLimitStore(deps)
    expect(after.list("cn").find((e) => e.model === "hy4")?.message).toBe("persist")
  })

  it("clears one (site, model) and keeps others", () => {
    const store = mk()
    store.record("intl", "a", { message: "a", retryAfter: null, at: 1000 })
    store.record("intl", "b", { message: "b", retryAfter: null, at: 1000 })
    store.clear("intl", "a")
    expect(store.list("intl").map((e) => e.model)).toEqual(["b"])
  })

  it("does not throw when writeFile fails", () => {
    const store = createRateLimitStore({
      path: "fake.json",
      readFile: () => "{}",
      writeFile: () => { throw new Error("disk full") },
      now: () => 1000,
    })
    expect(() => store.record("cn", "m", { message: "x", retryAfter: null, at: 1000 })).not.toThrow()
  })

  it("stores entries under ratelimit in the combined file and keeps settings/auth", () => {
    const dir = mkdtempSync(join(tmpdir(), "codebuddy-quota-"))
    try {
      const file = join(dir, "codebuddy-quota.json")
      writeFileSync(file, JSON.stringify({ refresh_minutes: 15, auth: { selected: "cn" } }))
      const store = createRateLimitStore({ dir, now: () => 1000 })
      store.record("intl", "m", { message: "busy", retryAfter: "120", at: 1000 })
      const parsed = JSON.parse(readFileSync(file, "utf8"))
      expect(parsed.refresh_minutes).toBe(15)
      expect(parsed.auth).toEqual({ selected: "cn" })
      expect(parsed.ratelimit.entries).toHaveLength(1)
      expect(store.list("intl")[0].message).toBe("busy")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("reads the ratelimit section from a combined file", () => {
    const raw = JSON.stringify({ ratelimit: { entries: [{ site: "cn", model: "m", message: "x", retryAfter: null, at: 1, unlockAt: null }] } })
    const store = createRateLimitStore({ path: "x.json", readFile: () => raw, now: () => 1000 })
    expect(store.list("cn").map((e) => e.model)).toEqual(["m"])
  })

  it("migrates a legacy ratelimit file and removes it after writing", () => {
    const dir = mkdtempSync(join(tmpdir(), "codebuddy-quota-"))
    try {
      const file = join(dir, "codebuddy-quota.json")
      const legacy = join(dir, "codebuddy-quota-ratelimit.json")
      writeFileSync(file, JSON.stringify({ refresh_minutes: 15 }))
      writeFileSync(legacy, JSON.stringify({ entries: [{ site: "cn", model: "m", message: "legacy", retryAfter: null, at: 1, unlockAt: null }] }))
      const store = createRateLimitStore({ dir, now: () => 1000 })
      expect(store.list("cn")[0].message).toBe("legacy")
      store.record("cn", "m2", { message: "new", retryAfter: null, at: 1000 })
      expect(existsSync(legacy)).toBe(false)
      const parsed = JSON.parse(readFileSync(file, "utf8"))
      expect(parsed.ratelimit.entries).toHaveLength(2)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("does not throw when the combined file is malformed", () => {
    const dir = mkdtempSync(join(tmpdir(), "codebuddy-quota-"))
    try {
      const file = join(dir, "codebuddy-quota.json")
      writeFileSync(file, "{ bad")
      const store = createRateLimitStore({ dir, now: () => 1000 })
      expect(store.list("cn")).toEqual([])
      expect(() => store.record("cn", "m", { message: "x", retryAfter: null, at: 1000 })).not.toThrow()
      expect(readFileSync(file, "utf8")).toBe("{ bad")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
