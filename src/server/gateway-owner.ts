import { HEALTH_BODY, processNonce, type ProxyServer } from "./proxy"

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
  probeTimer: ReturnType<typeof setInterval> | null
  /** In-flight cold bind; concurrent ensures await it instead of racing a second listen. */
  starting: Promise<ProxyServer | null> | null
  /** In-flight close of the previous server; a new cold bind waits for it. */
  closing: Promise<void> | null
}

/** Exposed for tests so they read the real key instead of a hardcoded copy. */
export const OWNER_KEY = Symbol.for("codebuddy-quota.gateway.owner")
const DEFAULT_GRACE_MS = 8000
const DEFAULT_PROBE_MS = 5000
const PROBE_TIMEOUT_MS = 2000

/**
 * The exact health payload proxy.ts serves. Parse the exported wire body once
 * so the probe compares against the shared contract instead of a copy of the
 * literal.
 */
const HEALTH_FIELDS = JSON.parse(HEALTH_BODY) as { status: string; service: string }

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
    probeTimer: null,
    starting: null,
    closing: null,
  }
  ;(globalThis as unknown as GlobalWithOwner)[OWNER_KEY] = created
  return created
}

export interface EnsureGatewayDeps {
  port: number
  createServer: () => ProxyServer
  start: (s: ProxyServer, port: number) => Promise<void>
  log: (s: string) => void
  /** Injected health probe; defaults to an HTTP GET of `/health`. */
  probe?: () => Promise<boolean>
  /** Probe interval in milliseconds (default 5000). */
  probeMs?: number
  /** Injected fetch for the default probe, so tests never touch the network. */
  fetchImpl?: typeof fetch
}

export interface ReleaseGatewayDeps {
  log: (s: string) => void
  graceMs?: number
}

/** A throwing injected logger must never break ownership bookkeeping. */
function safeLog(log: (s: string) => void, message: string): void {
  try {
    log(message)
  } catch {
    // ignore
  }
}

/** Node-style EADDRINUSE, matched by code or by the usual message text. */
function isEaddrinuse(error: unknown): boolean {
  if ((error as { code?: unknown } | null)?.code === "EADDRINUSE") return true
  const text = String((error as { message?: unknown } | null)?.message ?? error ?? "")
  return /EADDRINUSE|address already in use/i.test(text)
}

/**
 * Default probe: a bare `GET /health`. The body carries a process nonce so the
 * probe distinguishes its own gateway (nonce matches) from another OpenCode
 * instance serving the same port (nonce differs) — a foreign gateway is not
 * "recovered"; we log an actionable hint and keep probing without taking over.
 */
function makeDefaultProbe(deps: EnsureGatewayDeps): () => Promise<boolean> {
  const fetchImpl = deps.fetchImpl ?? fetch
  let foreignReported = false
  return async () => {
    try {
      const response = await fetchImpl(`http://127.0.0.1:${deps.port}/health`, {
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      })
      if (response.status !== 200) return false
      const body = (await response.json()) as {
        status?: string
        service?: string
        nonce?: string
      } | null
      if (body?.status !== HEALTH_FIELDS.status || body?.service !== HEALTH_FIELDS.service) {
        return false
      }
      if (body.nonce !== processNonce()) {
        if (!foreignReported) {
          foreignReported = true
          safeLog(
            deps.log,
            `another OpenCode instance is serving port ${deps.port}; close the duplicate instance (no takeover)`,
          )
        }
        return false
      }
      return true
    } catch {
      return false
    }
  }
}

/**
 * Diagnostic backstop for a port held by another process or a Windows orphan
 * socket. In-process reloads reuse the shared server and never reach here. The
 * loop only observes /health (own vs foreign via nonce); it never rebinds. The
 * loop is owned by `state`, so a reset / rebind / newer probe can cancel it.
 */
function startProbeLoop(state: GatewayOwnerState, deps: EnsureGatewayDeps): void {
  if (state.probeTimer !== null) {
    clearInterval(state.probeTimer)
    state.probeTimer = null
  }
  const probe = deps.probe ?? makeDefaultProbe(deps)
  const timer = setInterval(() => {
    void (async () => {
      let healthy = false
      try {
        healthy = await probe()
      } catch (error) {
        const reason = String((error as Error)?.message ?? error)
        safeLog(deps.log, `gateway probe error: ${reason}`)
        return
      }
      if (!healthy) return
      clearInterval(timer)
      if (state.probeTimer === timer) state.probeTimer = null
      // A healthy /health responder stops the diagnostic probe; this process
      // never (re)bound the port itself. The default probe already emitted an
      // own-vs-foreign nonce hint, so keep this line neutral — never claim a
      // takeover/recovery that did not happen.
      safeLog(deps.log, "gateway /health responder present; diagnostic probe stopped (no rebind by this process)")
    })()
  }, deps.probeMs ?? DEFAULT_PROBE_MS)
  // Do not keep the process alive solely for the backstop probe.
  timer.unref?.()
  state.probeTimer = timer
}

/**
 * Acquire the shared gateway. A live server is returned as-is — no re-bind and
 * no second `start`, so a plugin reload never opens a listen gap on the port.
 * A pending close is cancelled because a new holder has arrived.
 *
 * Create/start failures roll the ref count back. A non-EADDRINUSE failure is
 * rethrown unchanged; EADDRINUSE does not claim ownership (returns null) and
 * instead starts a diagnostic probe that watches for a healthy /health responder
 * (distinguishing own vs foreign by nonce). The probe never rebinds — recovery
 * still requires a later ensure (e.g. a plugin reload).
 */
export async function ensureGateway(deps: EnsureGatewayDeps): Promise<ProxyServer | null> {
  const state = owner()
  state.refs++
  if (state.closeTimer !== null) {
    clearTimeout(state.closeTimer)
    state.closeTimer = null
  }
  if (state.server !== null) return state.server
  // If a previous holder's server is still closing, wait for it to release the
  // port before attempting a cold bind. Otherwise the bind races the close,
  // hits EADDRINUSE, and leaves no owner once the old server finishes closing.
  if (state.closing !== null) await state.closing
  // A concurrent cold start must not race a second bind on the same port.
  // Everyone arriving while `starting` is pending awaits the same promise, so
  // start is invoked once and every caller observes the same outcome. The
  // shared promise normalizes EADDRINUSE to `null` exactly once; each caller
  // below rolls back its *own* ref when no server was actually acquired.
  if (state.starting === null) {
    state.starting = (async () => {
      try {
        const server = deps.createServer()
        await deps.start(server, deps.port)
        // A successful bind (cold or after a prior EADDRINUSE) means we now own
        // the port. Any leftover probe from an earlier EADDRINUSE is stale —
        // clear it so it cannot emit a false "foreign gateway" log or leak.
        if (state.probeTimer !== null) {
          clearInterval(state.probeTimer)
          state.probeTimer = null
        }
        state.server = server
        return server
      } catch (error) {
        if (isEaddrinuse(error)) {
          safeLog(deps.log, "gateway port in use; probing for recovery")
          startProbeLoop(state, deps)
          return null
        }
        throw error
      }
    })()
  }
  const starting = state.starting
  try {
    const server = await starting
    if (server === null) state.refs-- // EADDRINUSE: this caller never owned a server
    return server
  } catch (error) {
    state.refs-- // failed bind: roll back this caller's own ref
    throw error
  } finally {
    if (state.starting === starting) state.starting = null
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
  // An EADDRINUSE ensure returns null without holding a ref, but Task 4 still
  // disposes that null proxy. Clamp so such a redundant release cannot underflow
  // and permanently prevent a later last-holder release from reaching zero.
  // A redundant release must also leave `generation` untouched: bumping it would
  // invalidate an already-scheduled close timer and leak the port via a different
  // path. Only a real holder drop advances the generation.
  const hadHolder = state.refs > 0
  if (!hadHolder) {
    // A null-proxy setup (EADDRINUSE) holds no ref but may have left a probe
    // loop running. When the last instance disposes with no owned server, tear
    // the probe down so it cannot outlive the plugin. Do not touch generation
    // or any close timer — this release never represented a real holder.
    if (state.refs === 0 && state.server === null && state.probeTimer !== null) {
      clearInterval(state.probeTimer)
      state.probeTimer = null
    }
    return
  }
  state.generation++
  state.refs = Math.max(0, state.refs - 1)
  if (state.refs !== 0) return

  const generation = state.generation
  if (state.closeTimer !== null) clearTimeout(state.closeTimer)
  state.closeTimer = setTimeout(() => {
    state.closeTimer = null
    if (state.refs !== 0 || state.generation !== generation || state.server === null) return
    const server = state.server
    state.server = null
    // Track the in-flight close so a new cold bind waits for the port to be
    // released instead of racing it (which would EADDRINUSE and strand the
    // owner). Swallow close failures into a log — setup must stay non-fatal.
    const closing = server.close().catch((error: unknown) => {
      const reason = String((error as Error)?.message ?? error)
      try {
        deps.log(`gateway close error: ${reason}`)
      } catch {
        // A throwing injected logger must not turn into an unhandled rejection.
      }
    })
    state.closing = closing
    void closing.finally(() => {
      if (state.closing === closing) state.closing = null
    })
  }, deps.graceMs ?? DEFAULT_GRACE_MS)
}

/**
 * Drop the process-wide state and clear any pending timers. Test isolation
 * only: a fresh owner is lazily created by the next ensure/release/ref-count
 * call.
 */
export function resetGatewayOwnerForTests(): void {
  const state = readOwner()
  if (state === undefined) return
  if (state.closeTimer !== null) clearTimeout(state.closeTimer)
  if (state.probeTimer !== null) clearInterval(state.probeTimer)
  delete (globalThis as unknown as GlobalWithOwner)[OWNER_KEY]
}

/** Diagnostic/test hook: number of live holders of the shared gateway. */
export function getGatewayRefCount(): number {
  return owner().refs
}
