import { describe, expect, it } from "bun:test"
import { resolveSite } from "../../src/server/site-select"
import type { Site } from "../../src/shared"
import type { TokenCache } from "../../src/server/token-store"

const cache: TokenCache = {
  accounts: { cn: [], intl: [] },
  activeId: { cn: null, intl: null },
}

describe("resolveSite", () => {
  it("returns a valid requested site", () => {
    expect(resolveSite({ all: () => cache }, "intl")).toBe("intl")
    expect(resolveSite({ all: () => cache }, "cn")).toBe("cn")
  })

  it("falls back to cn when nothing is requested", () => {
    expect(resolveSite({ all: () => cache }, undefined)).toBe("cn")
  })

  it("falls back to cn for an invalid requested site", () => {
    expect(resolveSite({ all: () => cache }, "xx" as Site)).toBe("cn")
  })
})
