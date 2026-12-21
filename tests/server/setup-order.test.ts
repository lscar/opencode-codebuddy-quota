import { describe, expect, it } from "bun:test"
import { registerThenGateway } from "../../src/server/setup-order"

describe("registerThenGateway", () => {
  it("registers the RPC before the gateway's register callback and reuses the same registration", async () => {
    const order: string[] = []
    const registration = { dispose: async () => {} }

    const result = await registerThenGateway({
      register: async () => {
        order.push("register")
        return registration
      },
      setupGateway: async (deps) => {
        const reused = await deps.register()
        order.push("gateway-register")
        expect(reused).toBe(registration)
        return { proxy: null, dispose: async () => {} }
      },
    })

    expect(order).toEqual(["register", "gateway-register"])
    expect(result.registration).toBe(registration)
    expect(result.gw).toBeDefined()
  })

  it("does not call setupGateway when register throws", async () => {
    let gatewayCalled = false
    await expect(
      registerThenGateway({
        register: async () => {
          throw new Error("register failed")
        },
        setupGateway: async () => {
          gatewayCalled = true
          return { proxy: null, dispose: async () => {} }
        },
      }),
    ).rejects.toThrow("register failed")
    expect(gatewayCalled).toBe(false)
  })
})
