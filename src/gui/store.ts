import type { Site } from "../shared"
import { normalizeQuota, type Quota } from "./quota"

/** The shape `ctx.client.rpc(CodebuddyQuota)` satisfies; kept loose so tests can fake it. */
export interface QuotaClient {
  read(input: { site?: Site }): Promise<unknown>
  login?(input: { site: Site }): Promise<unknown>
  checkinClaim?(input: { site: Site }): Promise<unknown>
  switchAccount?(input: { site: Site; id: string }): Promise<unknown>
  removeAccount?(input: { site: Site; id: string }): Promise<unknown>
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
  /** Last reading per site, so a site switch never borrows the other site's numbers. */
  snapshots(): Partial<Record<Site, Quota>>
  /** The site a read is currently the latest request for, or null when idle. */
  pendingSite(): Site | null
  subscribe(listener: (q: Quota) => void): () => void
  refresh(options?: { force?: boolean; maxAgeMs?: number; site?: Site }): Promise<void>
  login(site: Site): Promise<boolean>
  claimCheckin(site: Site): Promise<{ ok: boolean; credit: number; error: string | null }>
  switchAccount(site: Site, id: string): Promise<{ ok: boolean; error: string | null }>
  removeAccount(site: Site, id: string): Promise<{ ok: boolean; error: string | null }>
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
      normalized.status === "error" &&
      opts.fallback &&
      opts.fallback.remaining !== null &&
      (opts.site === undefined || opts.fallback.site === opts.site)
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
  let lastSuccessSite: Site | undefined
  let lastAttempt = 0
  let inflight: { site?: Site; seq: number; promise: Promise<ReadOutcome> } | null = null
  let latestEmitSeq = 0
  let nextSeq = 0
  let latestSite: Site | null = null
  let pendingFor: Site | null = null
  let suppressedSite: Site | null = null
  const bySite: Partial<Record<Site, Quota>> = {}
  const retry = { tries: 0, timer: null as unknown | null, cancelled: false }
  const listeners = new Set<(q: Quota) => void>()

  const emit = (next: Quota) => {
    current = next
    for (const listener of listeners) listener(next)
  }

  function clearRetry(site?: Site) {
    timers.clearTimeout(retry.timer)
    retry.timer = null
    retry.tries = 0
    lastSuccessAt = now()
    lastSuccessSite = site
  }

  function onOutcome(o: ReadOutcome, site?: Site) {
    if (o.kind === "ok") clearRetry(site)
    else scheduleRetry()
    const s = site ?? o.quota.site
    bySite[s] = o.quota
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
    const target = site ?? latestSite ?? undefined
    if (inflight && inflight.site === target) {
      const o = await inflight.promise
      if (o.kind === "ok") clearRetry(target)
      return o
    }
    // A different site may be requested while another site's read is still in
    // flight. Starting it immediately avoids a stall; only the newest request
    // may emit, so a late reply from the superseded site is discarded.
    const seq = ++nextSeq
    latestEmitSeq = seq
    latestSite = target ?? null
    pendingFor = target ?? null
    // A failed read may fall back to `current`'s numbers. After an account
    // switch that snapshot belongs to the old account and must never be
    // resurrected for the new one (switchAccount clears `current` and marks
    // the site suppressed).
    const fallback =
      suppressedSite !== target &&
      current.remaining !== null &&
      (target === undefined || current.site === target) ? current : null
    const entry: { site?: Site; seq: number; promise: Promise<ReadOutcome> } = {
      site: target,
      seq,
      promise: Promise.resolve() as never,
    }
    entry.promise = readQuota({ getClient: client, fallback, now: now(), site: target })
    inflight = entry
    try {
      const o = await entry.promise
      if (latestEmitSeq === seq) onOutcome(o, target)
      return o
    } finally {
      if (inflight === entry) inflight = null
      if (pendingFor === (target ?? null) && nextSeq === seq) pendingFor = null
    }
  }

  const refresh = async (options: { force?: boolean; maxAgeMs?: number; site?: Site } = {}) => {
    const requested = options.site ?? latestSite ?? undefined
    if (options.force) {
      // A manual refresh (dialog button) is allowed during backoff and ends it early.
    } else if (retry.timer !== null) {
      return
    } else if (
      (requested === undefined || requested === lastSuccessSite) &&
      now() - lastSuccessAt < (options.maxAgeMs ?? refreshMs)
    ) {
      // Freshness is per site: a cn read a second ago must not make a hover
      // on intl look fresh and skip its first read.
      return
    }
    lastAttempt = now()
    await runOnce(requested)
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
    snapshots: () => bySite,
    pendingSite: () => pendingFor,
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
        if (ok) {
          // Never let the previous account's numbers/check-in survive under the
          // new account while the forced refresh is in flight or if it fails.
          // `current` is the fallback source for failed reads; clearing it (and
          // suppressing fallback for this site) stops an old-account snapshot
          // from being resurrected when the post-switch read fails.
          delete bySite[site]
          const empty = normalizeQuota(null, { now: now() })
          current = { ...empty, site }
          suppressedSite = site
          await refresh({ force: true, site })
          suppressedSite = null
        }
        return { ok, error: result?.error ?? null }
      } catch (error) {
        return { ok: false, error: String((error as Error)?.message ?? error) }
      }
    },
    async removeAccount(site, id) {
      const fn = client().removeAccount
      if (!fn) return { ok: false, error: "删除账号不可用" }
      try {
        const result = (await fn({ site, id })) as { ok?: boolean; error?: string | null } | null
        const ok = result?.ok === true
        if (ok) {
          // The removed account's numbers must not linger under the current
          // site snapshot; force a fresh read to rebuild the account list.
          delete bySite[site]
          const empty = normalizeQuota(null, { now: now() })
          current = { ...empty, site }
          suppressedSite = site
          await refresh({ force: true, site })
          suppressedSite = null
        }
        return { ok, error: result?.error ?? null }
      } catch (error) {
        return { ok: false, error: String((error as Error)?.message ?? error) }
      }
    },
    start,
    setRefreshMs,
  }
}
