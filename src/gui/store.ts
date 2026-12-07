import type { Site } from "../shared"
import { normalizeQuota, type Quota } from "./quota"

/** The shape `ctx.client.rpc(CodebuddyQuota)` satisfies; kept loose so tests can fake it. */
export interface QuotaClient {
  read(input: { site?: Site }): Promise<unknown>
  login?(input: { site: Site }): Promise<unknown>
  checkinClaim?(input: { site: Site }): Promise<unknown>
  switchAccount?(input: { site: Site; id: string }): Promise<unknown>
}

/** Injectable clock/timers so the backoff state machine can be tested deterministically. */
export interface Timers {
  setInterval(fn: () => void, ms: number): unknown
  clearInterval(id: unknown): void
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(id: unknown): void
}

export interface QuotaStore {
  read(): Quota
  subscribe(listener: (q: Quota) => void): () => void
  refresh(options?: { force?: boolean; maxAgeMs?: number; site?: Site }): Promise<void>
  login(site: Site): Promise<boolean>
  claimCheckin(site: Site): Promise<{ ok: boolean; credit: number; error: string | null }>
  switchAccount(site: Site, id: string): Promise<{ ok: boolean; error: string | null }>
  start(): () => void
  setRefreshMs(ms: number): void
}

export type ReadOutcome = { kind: "ok"; quota: Quota } | { kind: "failed"; quota: Quota }

/** Background safety net only; the capsule refreshes on hover and the dialog on open. */
export const DEFAULT_REFRESH_MS = 10 * 60_000
/** Hover refreshes only when the reading is older than this, so mouse traffic cannot spam. */
export const HOVER_MIN_AGE_MS = 60_000
const STALE_AFTER_RESUME_MS = 2 * 60_000
const MAX_RETRIES = 5

const idle = (status: "error", error: string | null): Quota => ({
  status,
  site: "cn",
  sites: [
    { site: "cn", available: false, accounts: [], activeId: null },
    { site: "intl", available: false, accounts: [], activeId: null },
  ],
  remaining: null,
  used: null,
  total: null,
  usedPct: null,
  timePct: null,
  diff: null,
  cycleStart: null,
  cycleEnd: null,
  resetAt: null,
  fetchedAt: null,
  ageSeconds: null,
  error,
  rateLimits: [],
  checkin: null,
})

/**
 * One read of the quota over the plugin RPC. `getClient` is a function because
 * the client changes when the server restarts and can itself throw — evaluating
 * it inside the try keeps that failure in the outcome instead of escaping.
 *
 * `ok:false` normally drops the fallback (quota.ts), but here the previous
 * numbers are deliberately restored when available: during GUI retries the user
 * should keep seeing the numbers already on screen rather than `--`.
 */
export async function readQuota(opts: {
  getClient: () => QuotaClient
  fallback?: Quota | null
  now?: number
  site?: Site
}): Promise<ReadOutcome> {
  const now = opts.now ?? Date.now()
  let body: unknown
  try {
    body = await opts.getClient().read(opts.site ? { site: opts.site } : {})
  } catch (error) {
    const message = String((error as Error)?.message ?? error)
    const quota = opts.fallback
      ? { ...opts.fallback, status: "stale" as const, error: message }
      : { ...idle("error", message), site: opts.site ?? "cn" }
    return { kind: "failed", quota }
  }
  const normalized = normalizeQuota(body, { now })
  // normalizeQuota's empty() hardcodes site "cn"; on a failed read there is no
  // payload to carry the site, so keep the site the user actually requested.
  const withSite = (q: Quota): Quota =>
    opts.site && q.remaining === null ? { ...q, site: opts.site } : q
  if (normalized.status === "stale" || normalized.status === "error") {
    // Restore the fallback only for the explicit `ok:false` case (payload said
    // unavailable). A stale reading already carries the numbers we want.
    const quota =
      normalized.status === "error" && opts.fallback && opts.fallback.remaining !== null
        ? { ...opts.fallback, status: "stale" as const, error: normalized.error }
        : withSite(normalized)
    return { kind: "failed", quota }
  }
  return { kind: "ok", quota: normalized }
}

export function createQuotaStore(
  client: () => QuotaClient,
  timers: Timers = globalThis,
  now: () => number = Date.now,
): QuotaStore {
  let current: Quota = normalizeQuota(null, { now: now() })
  let refreshMs = DEFAULT_REFRESH_MS
  let timerId: unknown = null
  let started = false
  let lastSuccessAt = 0
  let lastAttempt = 0
  let inflight: { site?: Site; promise: Promise<ReadOutcome> } | null = null
  const retry = { tries: 0, timer: null as unknown | null, cancelled: false }
  const listeners = new Set<(q: Quota) => void>()

  const emit = (next: Quota) => {
    current = next
    for (const listener of listeners) listener(next)
  }

  function clearRetry() {
    timers.clearTimeout(retry.timer)
    retry.timer = null
    retry.tries = 0
    lastSuccessAt = now()
  }

  function onOutcome(o: ReadOutcome) {
    if (o.kind === "ok") clearRetry()
    else scheduleRetry()
    // Emit unless explicitly cleaned up. Unit callers refresh() without start(),
    // and gating emission on `started` froze their reading at the initial value.
    if (!retry.cancelled) emit(o.quota)
  }

  function scheduleRetry() {
    // start() is the only entry to background scheduling: an unstarted store
    // must not leave pending timers behind (e.g. failed tests).
    if (retry.cancelled || !started) return
    if (retry.timer !== null) return
    if (retry.tries >= MAX_RETRIES) {
      retry.tries = 0
      return
    }
    const delay = 5_000 * 2 ** retry.tries
    retry.tries++
    retry.timer = timers.setTimeout(() => {
      retry.timer = null
      // A hover may slip into runOnce() as a reuser while this window is open;
      // that is harmless — reusers never start a new request or advance tries.
      if (!retry.cancelled) void runOnce()
    }, delay)
  }

  async function runOnce(site?: Site): Promise<ReadOutcome> {
    if (inflight) {
      if (inflight.site !== site) {
        await inflight.promise
        return runOnce(site)
      }
      const o = await inflight.promise
      if (o.kind === "ok") clearRetry()
      return o
    }
    // Only fall back to numbers belonging to the requested site — otherwise a
  // failed intl read would display cn's balance and reroute later hovers to cn.
  const fallback =
    current.remaining !== null && (site === undefined || current.site === site) ? current : null
    const entry: { site?: Site; promise: Promise<ReadOutcome> } = {
      site,
      promise: Promise.resolve() as never,
    }
    entry.promise = readQuota({ getClient: client, fallback, now: now(), site })
    inflight = entry
    try {
      const o = await entry.promise
      onOutcome(o)
      return o
    } finally {
      inflight = null
    }
  }

  const refresh = async (options: { force?: boolean; maxAgeMs?: number; site?: Site } = {}) => {
    if (options.force) {
      // A manual refresh (dialog button) is allowed during backoff and ends it early.
    } else if (retry.timer !== null) {
      return
    } else if (now() - lastSuccessAt < (options.maxAgeMs ?? refreshMs)) {
      return
    }
    lastAttempt = now()
    await runOnce(options.site)
  }

  const hasDocument = typeof globalThis.document !== "undefined"
  const tick = () => {
    if (hasDocument && globalThis.document.hidden) return
    void refresh()
  }
  const onVisible = () => {
    if (globalThis.document.hidden) return
    if (now() - lastAttempt >= STALE_AFTER_RESUME_MS) void refresh()
  }

  const start = () => {
    if (started) return () => {}
    started = true
    retry.cancelled = false
    timerId = timers.setInterval(tick, refreshMs)
    if (hasDocument) globalThis.document.addEventListener("visibilitychange", onVisible)
    void refresh({ force: true })
    return () => {
      retry.cancelled = true
      timers.clearTimeout(retry.timer)
      timers.clearInterval(timerId)
      if (hasDocument) globalThis.document.removeEventListener("visibilitychange", onVisible)
      started = false
    }
  }

  const setRefreshMs = (ms: number) => {
    refreshMs = ms
    if (!started) return
    timers.clearInterval(timerId)
    timerId = timers.setInterval(tick, refreshMs)
  }

  return {
    read: () => current,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    refresh,
    async login(site) {
      try {
        const loginFn = client().login
        if (!loginFn) return false
        const result = (await loginFn({ site })) as { ok?: boolean } | null
        const ok = result?.ok === true
        if (ok) await refresh({ force: true, site })
        return ok
      } catch {
        return false
      }
    },
    async claimCheckin(site) {
      const fn = client().checkinClaim
      if (!fn) return { ok: false, credit: 0, error: "签到不可用" }
      try {
        const result = (await fn({ site })) as {
          ok?: boolean; credit?: number; error?: string | null
        } | null
        const ok = result?.ok === true
        if (ok) await refresh({ force: true, site })
        return {
          ok,
          credit: typeof result?.credit === "number" ? result.credit : 0,
          error: result?.error ?? null,
        }
      } catch (error) {
        return { ok: false, credit: 0, error: String((error as Error)?.message ?? error) }
      }
    },
    async switchAccount(site, id) {
      const fn = client().switchAccount
      if (!fn) return { ok: false, error: "切换账号不可用" }
      try {
        const result = (await fn({ site, id })) as { ok?: boolean; error?: string | null } | null
        const ok = result?.ok === true
        if (ok) await refresh({ force: true, site })
        return { ok, error: result?.error ?? null }
      } catch (error) {
        return { ok: false, error: String((error as Error)?.message ?? error) }
      }
    },
    start,
    setRefreshMs,
  }
}
