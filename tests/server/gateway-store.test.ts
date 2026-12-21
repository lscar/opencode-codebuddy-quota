import { afterEach, describe, expect, it } from "bun:test"
import { resetSharedTokenStoreForTests, sharedTokenStore } from "../../src/server/token-store"

// The gateway binds the port once and survives plugin reloads on globalThis.
// Wiring a per-instance TokenStore into that shared server leaves it holding a
// stale snapshot after an in-process reload (switch account / re-login), so
// every proxied chat keeps billing the old credential. The proxy must read the
// one process-wide store instead of constructing a fresh one per setup.
describe("gateway token store survives plugin reload", () => {
  afterEach(() => resetSharedTokenStoreForTests())

  it("sharedTokenStore returns the same instance across calls (simulated reload)", () => {
    const first = sharedTokenStore()
    const second = sharedTokenStore()
    // A later plugin setup reuses the exact object the live proxy holds, rather
    // than a new snapshot that would keep serving the old active credential.
    expect(second).toBe(first)
  })

  it("resetSharedTokenStoreForTests clears the process-wide instance", () => {
    const first = sharedTokenStore()
    resetSharedTokenStoreForTests()
    expect(sharedTokenStore()).not.toBe(first)
  })
})
