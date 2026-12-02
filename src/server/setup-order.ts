import type { GatewaySetup } from "./gateway-setup"

/**
 * Register the RPC handlers before acquiring the gateway. The GUI fires its
 * first quota read the moment it mounts, so a handler that is only registered
 * after the gateway bind leaves a window where that read gets a 400 and the
 * battery shows a stale hatch. Registering first closes that window; the
 * gateway's register callback merely reuses the same registration.
 */
export async function registerThenGateway<T>(deps: {
  register(): Promise<T>
  setupGateway(deps: { register(): Promise<T> }): Promise<GatewaySetup>
}): Promise<{ registration: T; gw: GatewaySetup }> {
  const registration = await deps.register()
  const gw = await deps.setupGateway({ register: async () => registration })
  return { registration, gw }
}
