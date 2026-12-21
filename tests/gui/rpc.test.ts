import { describe, expect, it } from "bun:test"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
const { makeRpc } = require("../../gui/rpc.js") as {
  makeRpc: (server: { RpcAsync: (...args: any[]) => Promise<any> }) =>
    (method: string, input?: object) => Promise<any>
}

describe("gui/rpc.js — Server.RpcAsync response envelope", () => {
  it("unwraps the { output } envelope the HTTP layer wraps method results in", async () => {
    // The real HTTP body of POST /api/rpc/<id>/<method> is { output: <method result> }.
    // Server.RpcAsync returns that body as res.json; the old generated client
    // (ctx.client.rpc) unwrapped it for us, so the migrated GUI must do it too.
    const server = {
      RpcAsync: async () => ({ ok: true, status: 200, json: { output: { sites: [{ site: "cn" }] } } }),
    }
    const rpc = makeRpc(server)
    const result = await rpc("listAccounts", {})
    expect(result).toEqual({ sites: [{ site: "cn" }] })
  })

  it("uses error from an rpc error envelope for a non-2xx response", async () => {
    const server = {
      RpcAsync: async () => ({
        ok: false,
        status: 400,
        json: { _tag: "RpcError", type: "rpc.invalid_input", message: "Expected object" },
        error: "Bad Request",
      }),
    }
    const rpc = makeRpc(server)
    await expect(rpc("read", {})).rejects.toThrow(/Expected object|Bad Request/)
  })

  it("does not double-unwrap when a method's own result happens to contain an output key", async () => {
    // Only the outer HTTP envelope is unwrapped; a method returning { output: ... }
    // as its own payload must be handed back intact.
    const server = {
      RpcAsync: async () => ({ ok: true, status: 200, json: { output: { output: "keep" } } }),
    }
    const rpc = makeRpc(server)
    expect(await rpc("someMethod", {})).toEqual({ output: "keep" })
  })
})
