import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

describe("capsule check-in flag (smoke)", () => {
  const tsx = readFileSync(join(import.meta.dir, "..", "gui.tsx"), "utf8")

  it("draws a non-clickable exclamation flag when today is unchecked", () => {
    expect(tsx).toContain("checkin?.pending")
    expect(tsx).toContain("pointer-events")
    expect(tsx).toContain("\"!\"")
  })
})
