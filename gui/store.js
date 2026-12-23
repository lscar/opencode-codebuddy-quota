// Quota state shared by the header capsule, the quota dialog and the settings
// page. Mirrors the pre-migration store.ts (per-site snapshots, pending site,
// newest-request-wins) with the extra rules the RPC-based host needs:
// - every read normalises via normalizeQuota;
// - an account switch/removal clears the site's snapshot so the old account's
//   numbers can never linger under the new one;
// - `refreshMinutes` follows the settings page (no disk polling);
// - `viewSite` is the site on display (GUI memory only; the server has no
//   selected site anymore) and `viewId[site]` is the displayed account, which
//   decouples what the dialog shows from the credential/default account.

const { normalizeQuota, idleQuota, DEFAULT_SITES } = require("./dialog-helpers.js")
const { errorText } = require("./rpc.js")

const DEFAULT_REFRESH_MINUTES = 10
const SITE_ORDER = ["cn", "intl"]

/** True for the two sites the plugin knows; anything else is a caller bug. */
function isSite(value) {
  return value === "cn" || value === "intl"
}

/**
 * Pick the site to show at startup: the first site in cn -> intl order that
 * has a default account (activeId non-null and present in its account list).
 * Returns null when neither site has one, which keeps the "—" empty shell.
 * @param {Array<{ site: string, accounts?: Array<{ id: string }>, activeId?: string | null }>} sites
 * @returns {"cn" | "intl" | null}
 */
function bootstrapSite(sites) {
  const list = Array.isArray(sites) ? sites : []
  for (const site of SITE_ORDER) {
    const info = list.find((s) => s && s.site === site)
    if (!info || typeof info.activeId !== "string" || info.activeId === "") continue
    const accounts = Array.isArray(info.accounts) ? info.accounts : []
    if (accounts.some((a) => a && a.id === info.activeId)) return site
  }
  return null
}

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
  let viewSite = "cn"
  // Displayed account per site. Empty means "follow activeId".
  const viewId = {}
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

  /** Drop a site's snapshot so the next read never resurrects another account's numbers. */
  function clearSite(site) {
    delete snapshots[site]
  }

  /**
   * Read one site's quota, optionally for a specific account. The newest
   * request wins: a late reply from a superseded request is discarded. Keep
   * the previous reading for that site on a failed read (stale) instead of
   * blanking the dialog; callers that switch site/account clear the snapshot
   * first so a stale reading can never belong to a different account.
   */
  async function refresh(options) {
    const opts = options || {}
    const site = opts.site || viewSite
    // A bare refresh (dialog open, 刷新, retry notice, hover/timer read) must
    // re-read the account the user is looking at; otherwise the server replies
    // with activeId and its numbers land under the pill labelled viewId.
    const accountId = opts.accountId || viewId[site] || undefined
    const seq = ++latestSeq
    pendingSite = site
    emit()
    const fallback = snapshots[site] && snapshots[site].remaining !== null ? snapshots[site] : null
    let body
    let failed = null
    try {
      body = await rpc("read", accountId ? { site, accountId } : { site })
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
    // Reconcile the displayed account against the real account list: an
    // account removed in the dialog or in settings must not leave viewId
    // pointing at a pill that no longer exists.
    for (const key of Object.keys(viewId)) {
      const info = sites.find((s) => s && s.site === key)
      if (info && Array.isArray(info.accounts) && !info.accounts.some((a) => a && a.id === viewId[key])) {
        delete viewId[key]
      }
    }
    snapshots[site] = next
    current = next
    emit()
    if (deps.onChange) deps.onChange(current)
  }

  const refreshAfterMutation = clearSiteSnapshot

  /** Switch the displayed site. The old site's snapshot is dropped so its numbers never show under the new site. */
  async function setViewSite(site) {
    if (!isSite(site)) throw new Error(`invalid site: ${String(site)}`)
    viewSite = site
    clearSite(site)
    await refresh({ site })
  }

  /** Pick the account shown for a site. viewId stays in memory; activeId/credentials are untouched. */
  async function setViewAccount(site, id) {
    if (!isSite(site)) throw new Error(`invalid site: ${String(site)}`)
    if (typeof id !== "string" || id === "") throw new Error("account id is required")
    viewId[site] = id
    clearSite(site)
    await refresh({ site, accountId: id })
  }

  /** The account the UI should label as displayed: the chosen viewId, else the site's activeId. */
  function displayAccount(site) {
    const sites = current.sites && current.sites !== DEFAULT_SITES ? current.sites : []
    const info = sites.find((s) => s && s.site === site)
    const accounts = info && Array.isArray(info.accounts) ? info.accounts : []
    // Only a viewId that still names one of the site's accounts can be shown;
    // a stale one would highlight nothing and mislabel the rendered numbers.
    if (viewId[site] && accounts.some((a) => a && a.id === viewId[site])) return viewId[site]
    return info && info.activeId ? info.activeId : null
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

  async function claimCheckin(site, accountId) {
    try {
      const r = await rpc("checkinClaim", accountId ? { site, accountId } : { site })
      const ok = !!r && r.ok === true
      if (ok) await refresh(accountId ? { site, accountId } : { site })
      return { ok, credit: r && typeof r.credit === "number" ? r.credit : 0, error: (r && r.error) || null }
    } catch (error) {
      return { ok: false, credit: 0, error: errorText(error) }
    }
  }

  async function claimTravel(site, accountId) {
    try {
      const r = await rpc("travelClaim", accountId ? { site, accountId } : { site })
      const ok = !!r && r.ok === true
      if (ok) await refresh(accountId ? { site, accountId } : { site })
      return { ok, credit: r && typeof r.credit === "number" ? r.credit : 0, error: (r && r.error) || null }
    } catch (error) {
      return { ok: false, credit: 0, error: errorText(error) }
    }
  }

  async function departTravel(site, accountId) {
    try {
      const r = await rpc("travelDepart", accountId ? { site, accountId } : { site })
      const ok = !!r && r.ok === true
      if (ok) await refresh(accountId ? { site, accountId } : { site })
      return { ok, error: (r && r.error) || null }
    } catch (error) {
      return { ok: false, error: errorText(error) }
    }
  }

  /** Clear the displayed site's snapshot before re-reading after a credential mutation. */
  async function clearSiteSnapshot(site) {
    clearSite(site)
    current = { ...idleQuota(site, null), sites: current.sites }
    emit()
    if (deps.onChange) deps.onChange(current)
    await refresh({ site })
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
      if (ok) {
        // The removed account may be the displayed one; drop the choice before
        // the follow-up read so it targets the surviving default instead.
        if (viewId[site] === id) delete viewId[site]
        await refreshAfterMutation(site)
      }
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
    clearSiteSnapshot,
    login,
    claimCheckin,
    claimTravel,
    departTravel,
    viewSite: () => viewSite,
    setViewSite,
    displayAccount,
    setViewAccount,
    bootstrapSite,
    switchAccount,
    removeAccount,
    refreshMinutes,
  }
}

module.exports = { createQuotaStore, bootstrapSite, DEFAULT_REFRESH_MINUTES }
