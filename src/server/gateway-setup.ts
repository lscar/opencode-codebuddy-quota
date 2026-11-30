import type { ensureGateway, releaseGateway } from "./gateway-owner"
import type { ProxyServer } from "./proxy"
import { PROXY_PORT } from "../shared"

/**
 * Pure startup wiring: acquire the shared gateway, register the RPC handlers,
 * and hand back a dispose that only drops one owner reference. All deps are
 * injected so this can be tested without binding a port or touching `ctx`.
 */
export interface SetupGatewayDeps {
  ensureGateway: typeof ensureGateway
  releaseGateway: typeof releaseGateway
  createServer: () => ProxyServer
  register: () => Promise<{ dispose(): void }>
  log: (s: string) => void
}

export interface GatewaySetup {
  proxy: ProxyServer | null
  dispose: () => Promise<void>
}

/**
 * The owner handles create/start failure bookkeeping (including its own ref
 * rollback), so only a failure AFTER a successful ensure needs a matching
 * release here. Closing the shared server is the owner's grace-period job;
 * dispose must never close it directly.
 */
export async function setupGateway(deps: SetupGatewayDeps): Promise<GatewaySetup> {
  let proxy: ProxyServer | null = null
  let holdsRef = false
  try {
    proxy = await deps.ensureGateway({
      port: PROXY_PORT,
      createServer: deps.createServer,
      start: (server, port) => server.start(port),
      log: deps.log,
    })
    // A non-null proxy is a real acquired ref. EADDRINUSE returns null *after*
    // ensureGateway already rolled its own ref back, so null means "not held".
    holdsRef = proxy !== null
  } catch (error) {
    // A bind failure other than EADDRINUSE must stay non-fatal, as it was before
    // the shared-owner refactor: log it and let the rest of setup (RPC/providers)
    // proceed. ensureGateway already rolled back its own ref — no release.
    const reason = String((error as Error)?.message ?? error)
    try {
      deps.log(`gateway bind failed; proxy unavailable (non-fatal): ${reason}`)
    } catch {
      // a throwing logger must never turn a non-fatal bind failure fatal
    }
  }

  try {
    await deps.register()
  } catch (error) {
    if (holdsRef) await deps.releaseGateway({ log: deps.log })
    throw error
  }

  // Only an instance that actually acquired a ref may release it. Releasing
  // from a null-proxy instance would decrement a *different* live holder and,
  // after grace, close a server this instance never owned. The released guard
  // makes dispose idempotent so a repeated call cannot double-release.
  let released = false
  return {
    proxy,
    dispose: async () => {
      if (released) return
      released = true
      if (holdsRef) await deps.releaseGateway({ log: deps.log })
    },
  }
}
