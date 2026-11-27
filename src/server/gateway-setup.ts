import type { ensureGateway, releaseGateway } from "./gateway-owner"
import type { ProxyServer } from "./proxy"

const PROXY_PORT = 7688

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
  const proxy = await deps.ensureGateway({
    port: PROXY_PORT,
    createServer: deps.createServer,
    start: (server, port) => server.start(port),
    log: deps.log,
  })

  try {
    await deps.register()
  } catch (error) {
    await deps.releaseGateway({ log: deps.log })
    throw error
  }

  return {
    proxy,
    dispose: async () => {
      await deps.releaseGateway({ log: deps.log })
    },
  }
}
