// Thin wrapper over the host's plugin RPC transport. The server registers its
// handlers under ctx.rpc.register("codebuddy-quota", handlers) (see server.ts),
// and every method's input/output is described in rpc.ts.

const RPC_ID = "codebuddy-quota"

/**
 * Build an rpc(method, input) function bound to the window's Server service.
 * Resolves with the JSON body (2xx). Throws for non-2xx, carrying the body's
 * `error` when present so callers can surface a useful message.
 */
function makeRpc(Server) {
  return async function rpc(method, input) {
    const res = await Server.RpcAsync(RPC_ID, method, input || {})
    if (!res) throw new Error(`RPC ${method} 无响应`)
    const body = res.json
    if (!res.ok) {
      const message =
        (body && typeof body.error === "string" && body.error) ||
        (body && typeof body.message === "string" && body.message) ||
        res.error ||
        `RPC ${method} 失败（${res.status}）`
      throw new Error(message)
    }
    // The HTTP layer wraps every method result in { output: <result> }. The old
    // generated client (ctx.client.rpc) unwrapped it for us; Server.RpcAsync
    // hands back the raw body, so unwrap exactly one level here. A method whose
    // own result contains an `output` key must be returned intact.
    if (body && typeof body === "object" && "output" in body) return body.output
    return body
  }
}

/** Stringify an unknown throwable for display. */
function errorText(error) {
  if (!error) return "未知错误"
  if (typeof error === "string") return error
  if (typeof error.message === "string" && error.message) return error.message
  return String(error)
}

module.exports = { RPC_ID, makeRpc, errorText }
