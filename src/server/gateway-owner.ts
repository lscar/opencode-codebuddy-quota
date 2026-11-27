import type { ProxyServer } from "./proxy"

/**
 * Process-wide owner of the single bound gateway. The state lives on globalThis
 * behind a Symbol.for key (not in module scope) because OpenCode reloads a
 * plugin by re-evaluating its modules: module-level state is lost, while
 * globalThis survives. Symbol.for gives every plugin instance the same key.
 */
export interface GatewayOwnerState {
  server: ProxyServer | null
  refs: number
  closeTimer: ReturnType<typeof setTimeout> | null
  generation: number
}

const OWNER_KEY = Symbol.for("codebuddy-quota.gateway.owner")
const DEFAULT_GRACE_MS = 8000

type GlobalWithOwner = Record<PropertyKey, GatewayOwnerState | undefined>

function readOwner(): GatewayOwnerState | undefined {
  return (globalThis as unknown as GlobalWithOwner)[OWNER_KEY]
}

function owner(): GatewayOwnerState {
  const existing = readOwner()
  if (existing) return existing
  const created: GatewayOwnerState = {
    server: null,
    refs: 0,
    closeTimer: null,
    generation: 0,
  }
  ;(globalThis as unknown as GlobalWithOwner)[OWNER_KEY] = created
  return created
}

export interface EnsureGatewayDeps {
  port: number
  createServer: () => ProxyServer
  start: (s: ProxyServer, port: number) => Promise<void>
  log: (s: string) => void
  graceMs?: number
}

export interface ReleaseGatewayDeps {
  log: (s: string) => void
  graceMs?: number
}

/**
 * Acquire the shared gateway. A live server is returned as-is — no re-bind and
 * no second `start`, so a plugin reload never opens a listen gap on the port.
 * A pending close is cancelled because a new holder has arrived.
 *
 * Any failure to create/start rolls the ref count back and rethrows unchanged;
 * the EADDRINUSE probe is a separate concern handled by the caller.
 */
export async function ensureGateway(deps: EnsureGatewayDeps): Promise<ProxyServer | null> {
  const state = owner()
  state.refs++
  if (state.closeTimer !== null) {
    clearTimeout(state.closeTimer)
    state.closeTimer = null
  }
  if (state.server !== null) return state.server
  try {
    const server = deps.createServer()
    await deps.start(server, deps.port)
    state.server = server
    return server
  } catch (error) {
    state.refs--
    throw error
  }
}

/**
 * Release one holder. The server is closed only after the last holder is gone
 * AND a grace window has passed, so a reload's release/ensure pair does not
 * tear down a listener that is immediately re-acquired.
 *
 * The generation is captured when the timer is scheduled: if a later
 * release/ensure cycle changes it, a stale timer that still runs must not
 * close a server bound by that newer cycle.
 */
export function releaseGateway(deps: ReleaseGatewayDeps): void {
  const state = owner()
  state.generation++
  state.refs--
  if (state.refs !== 0) return

  const generation = state.generation
  if (state.closeTimer !== null) clearTimeout(state.closeTimer)
  state.closeTimer = setTimeout(() => {
    state.closeTimer = null
    if (state.refs !== 0 || state.generation !== generation || state.server === null) return
    const server = state.server
    state.server = null
    void server.close().catch((error: unknown) => {
      const reason = String((error as Error)?.message ?? error)
      try {
        deps.log(`gateway close error: ${reason}`)
      } catch {
        // A throwing injected logger must not turn into an unhandled rejection.
      }
    })
  }, deps.graceMs ?? DEFAULT_GRACE_MS)
}

/**
 * Drop the process-wide state and clear any pending timer. Test isolation only:
 * a fresh owner is lazily created by the next ensure/release/ref-count call.
 */
export function resetGatewayOwnerForTests(): void {
  const state = readOwner()
  if (state?.closeTimer !== null && state?.closeTimer !== undefined) {
    clearTimeout(state.closeTimer)
  }
  delete (globalThis as unknown as GlobalWithOwner)[OWNER_KEY]
}

/** Diagnostic/test hook: number of live holders of the shared gateway. */
export function getGatewayRefCount(): number {
  return owner().refs
}
