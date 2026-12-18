// Quota state shared by the header capsule, the quota dialog and the settings
// page. Mirrors the pre-migration store.ts (per-site snapshots, pending site,
// newest-request-wins) with the extra rules the RPC-based host needs:
// - every read normalises via normalizeQuota;
// - an account switch/removal clears the site's snapshot so the old account's
//   numbers can never linger under the new one;
// - `refreshMinutes` follows the settings page (no disk polling).

const { normalizeQuota, idleQuota, DEFAULT_SITES } = require("./dialog-helpers.js")
const { errorText } = require("./rpc.js")

const DEFAULT_REFRESH_MINUTES = 10

/**
 * @param {object} deps
 * @param {(method: string, input?: object) => Promise<any>} deps.rpc
 * @param {() => number} [deps.now]
 * @param {{ get: () => number, set: (n: number) => void }} deps.refreshMinutes
 */
function createQuotaStore(deps) {
  const rpc = deps.rpc
  const now = deps.now || Date.now
  const refreshMinutes = deps.refreshMinutes || { get: () => DEFAULT_REFRESH_MINUTES, set: () => {} }

  let current = idleQuota("cn", null)
  current.status = "error"
  let pendingSite = null
  let latestSeq = 0
  let inflight = null
  const snapshots = {}
  const listeners = new Set()

  const emit = () => {
    for (const listener of listeners) listener(current)
  }
  const subscribe = (listener) => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }

  /**
   * Read one site's quota. The newest request wins: a late reply from a
   * superseded request is discarded. Keep the previous reading for that site
   * on a failed read (stale) instead of blanking the dialog.
   */
  async function refresh(options) {
    const opts = options || {}
    const site = opts.site || (current.site === "intl" ? "intl" : "cn")
    const seq = ++latestSeq
    pendingSite = site
    emit()
    const fallback = snapshots[site] && snapshots[site].remaining !== null ? snapshots[site] : null
    let body
    let failed = null
    try {
      body = await rpc("read", { site })
    } catch (error) {
      failed = errorText(error)
    }
    if (seq !== latestSeq) return
    pendingSite = null
    let next
    if (failed !== null) {
      next = fallback ? { ...fallback, status: "stale", error: failed } : idleQuota(site, failed)
    } else {
      next = normalizeQuota(body, { now: now(), fallback })
    }
    // A failed payload carries the default site list; keep the last known one
    // so the dialog's site tags and account rows do not blank out.
    const sites = next.sites && next.sites !== DEFAULT_SITES && next.sites.length > 0 ? next.sites : current.sites
    next = { ...next, sites }
    snapshots[site] = next
    current = next
    emit()
    if (deps.onChange) deps.onChange(current)
  }

  /** Drop a site's snapshot so the next read never resurrects another account's numbers. */
  function clearSite(site) {
    delete snapshots[site]
  }

  async function refreshAfterMutation(site) {
    clearSite(site)
    current = { ...idleQuota(site, null), sites: current.sites }
    emit()
    if (deps.onChange) deps.onChange(current)
    await refresh({ site })
  }

  async function login(site) {
    try {
      const r = await rpc("login", { site })
      if (!r || r.ok !== true) return { ok: false, error: (r && r.error) || null }
      await refresh({ site })
      return { ok: true, error: null }
    } catch (error) {
      return { ok: false, error: errorText(error) }
    }
  }

  async function claimCheckin(site) {
    try {
      const r = await rpc("checkinClaim", { site })
      const ok = !!r && r.ok === true
      if (ok) await refresh({ site })
      return { ok, credit: r && typeof r.credit === "number" ? r.credit : 0, error: (r && r.error) || null }
    } catch (error) {
      return { ok: false, credit: 0, error: errorText(error) }
    }
  }

  async function switchAccount(site, id) {
    try {
      const r = await rpc("switchAccount", { site, id })
      const ok = !!r && r.ok === true
      if (ok) await refreshAfterMutation(site)
      return { ok, error: (r && r.error) || null }
    } catch (error) {
      return { ok: false, error: errorText(error) }
    }
  }

  async function removeAccount(site, id) {
    try {
      const r = await rpc("removeAccount", { site, id })
      const ok = !!r && r.ok === true
      if (ok) await refreshAfterMutation(site)
      return { ok, error: (r && r.error) || null }
    } catch (error) {
      return { ok: false, error: errorText(error) }
    }
  }

  return {
    read: () => current,
    snapshots: () => snapshots,
    pendingSite: () => pendingSite,
    subscribe,
    refresh,
    login,
    claimCheckin,
    switchAccount,
    removeAccount,
    refreshMinutes,
  }
}

module.exports = { createQuotaStore, DEFAULT_REFRESH_MINUTES }
