import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { SITE_ENDPOINTS, type Site } from "../shared"
import { configPath, readQuotaFile, removeLegacyFile, updateQuotaSection } from "./config"
import { refreshHeaders } from "./headers"
import type { SiteAuth } from "./login"

/**
 * Two-site cache. `accounts`/`activeId` reserve room for future multi-account.
 * `aliases` maps an account id to a display name; it is optional so hand-written
 * test literals (and old cache files) need no migration.
 */
export interface TokenCache {
  accounts: Record<Site, SiteAuth[]>
  activeId: Record<Site, string | null>
  aliases?: Record<string, string>
}

/** Legacy per-store file name; kept only as a migration input. */
export const LEGACY_CACHE_FILENAME = "codebuddy-quota-auth.json"

/** Combined file path; when `dir` is supplied it points at the combined file in that directory. */
export function cachePath(dir?: string): string {
  return dir ? join(dir, "codebuddy-quota.json") : configPath()
}

/** Parse an auth section or a legacy standalone cache document. */
function parseCacheText(text: string): TokenCache | null {
  try {
    const parsed = JSON.parse(text) as unknown
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const whole = parsed as Record<string, unknown>
      const section = whole.auth && typeof whole.auth === "object" && !Array.isArray(whole.auth)
        ? (whole.auth as Record<string, unknown>)
        : null
      if (section) return parseCache(section)
      // A legacy standalone cache is itself the auth document.
      if (whole.accounts || whole.cn || whole.intl) return parseCache(whole)
    }
  } catch {
    // Malformed: caller falls back to an empty cache.
  }
  return null
}

function legacyCachePath(dirOrFile?: string): string {
  if (!dirOrFile) return join(dirname(configPath()), LEGACY_CACHE_FILENAME)
  return join(dirOrFile.endsWith(".json") ? dirname(dirOrFile) : dirOrFile, LEGACY_CACHE_FILENAME)
}

const emptyCache = (): TokenCache => ({
  accounts: { cn: [], intl: [] },
  activeId: { cn: null, intl: null },
  aliases: {},
})

/** Keep only well-formed aliases: a hand-edited cache must not inject numbers. */
const readAliases = (value: unknown): Record<string, string> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {}
  const out: Record<string, string> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry === "string" && entry.length > 0) out[key] = entry
  }
  return out
}

type ReadFile = () => string
type WriteFile = (path: string, data: string) => void

const isRecordValue = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

/** Guard against a hand-corrupted cache entry with missing/ill-typed fields. */
const isSiteAuth = (v: unknown): v is SiteAuth => {
  if (typeof v !== "object" || v === null) return false
  const a = v as Record<string, unknown>
  return (
    typeof a.id === "string" &&
    typeof a.accessToken === "string" &&
    typeof a.refreshToken === "string" &&
    typeof a.expiresAt === "number" &&
    typeof a.refreshExpiresAt === "number" &&
    typeof a.uid === "string" &&
    (a.endpoint === undefined || typeof a.endpoint === "string") &&
    (a.enterpriseId === null || typeof a.enterpriseId === "string")
  )
}
const filterAuths = (v: unknown): SiteAuth[] =>
  Array.isArray(v) ? (v as unknown[]).filter(isSiteAuth) : []

/** Resolve each cached account's endpoint, honouring an explicit user override. */
function withSiteRouting(accounts: SiteAuth[], site: Site): SiteAuth[] {
  const fallback = SITE_ENDPOINTS[site]
  // Build a fresh row instead of spreading: legacy cache rows carry removed
  // realmDomain/usageHost keys that must not survive into a future write.
  return accounts.map((a) => ({
    id: a.id,
    accessToken: a.accessToken,
    refreshToken: a.refreshToken,
    expiresAt: a.expiresAt,
    refreshExpiresAt: a.refreshExpiresAt,
    uid: a.uid,
    enterpriseId: a.enterpriseId,
    endpoint: a.endpoint || fallback,
  }))
}

/** Parse the `auth` section (or an old standalone cache document). */
function parseCache(parsed: Record<string, unknown>): TokenCache {
  // New format: { accounts, activeId }; old `auth.selected` keys are ignored.
  if (parsed.accounts && typeof parsed.accounts === "object") {
    const accounts = parsed.accounts as Record<string, unknown>
    const active = (parsed.activeId ?? {}) as Record<string, unknown>
    const cn = filterAuths(accounts.cn)
    const intl = filterAuths(accounts.intl)
    const pick = (listed: unknown, accounts: SiteAuth[]): string | null => {
      const id = typeof listed === "string" ? listed : (accounts[0]?.id ?? null)
      return id && accounts.some((a) => a.id === id) ? id : (accounts[0]?.id ?? null)
    }
    return {
      accounts: { cn: withSiteRouting(cn, "cn"), intl: withSiteRouting(intl, "intl") },
      activeId: { cn: pick(active.cn, cn), intl: pick(active.intl, intl) },
      aliases: readAliases(parsed.aliases),
    }
  }

  // Old format: { cn: SiteAuth|null, intl: SiteAuth|null }
  const rawCn = isSiteAuth(parsed.cn) ? parsed.cn : null
  const rawIntl = isSiteAuth(parsed.intl) ? parsed.intl : null
  const cn = rawCn ? withSiteRouting([rawCn], "cn")[0] : null
  const intl = rawIntl ? withSiteRouting([rawIntl], "intl")[0] : null
  const accounts: Record<Site, SiteAuth[]> = {
    cn: cn ? [cn] : [],
    intl: intl ? [intl] : [],
  }
  return {
    accounts,
    activeId: { cn: cn?.id ?? null, intl: intl?.id ?? null },
    aliases: readAliases(parsed.aliases),
  }
}

/** Read the `auth` section, falling back to the legacy file when the combined file has none. */
export function readCache(readFile?: ReadFile, path: string = configPath()): TokenCache {
  if (readFile) return parseCacheText(readFile()) ?? emptyCache()
  const whole = readQuotaFile(path)
  if (whole && "auth" in whole) {
    if (!isRecordValue(whole.auth)) return emptyCache()
    const parsed = parseCache(whole.auth)
    // First-run migration: `ensureConfigFile` creates the combined file with
    // an empty default auth section *before* the store first reads it. If that
    // section is empty but a legacy auth file still has credentials, fall back
    // to the legacy file so the user is not silently logged out (and those
    // accounts are not overwritten by the next write).
    const empty = parsed.accounts.cn.length === 0 && parsed.accounts.intl.length === 0
    if (empty) {
      const legacy = parseCacheText(readQuotaFileText(legacyCachePath(path)))
      if (legacy && (legacy.accounts.cn.length > 0 || legacy.accounts.intl.length > 0)) return legacy
    }
    return parsed
  }
  return parseCacheText(readQuotaFileText(legacyCachePath(path))) ?? emptyCache()
}

function readQuotaFileText(path: string): string {
  try {
    return readFileSync(path, "utf8")
  } catch {
    return ""
  }
}

export function writeCache(
  cache: TokenCache,
  writeFile?: WriteFile,
  dir?: string,
  prev: TokenCache = cache,
): void {
  if (writeFile) {
    const path = cachePath(dir)
    writeFile(path, JSON.stringify(cache, null, 2))
    return
  }
  const combinedPath = dir ? join(dir, "codebuddy-quota.json") : configPath()
  const legacyPath = legacyCachePath(dir)
  const existing = readQuotaFile(combinedPath)
  // A malformed auth section must not be replaced (or its legacy fallback dropped).
  if (existing && "auth" in existing && !isRecordValue(existing.auth)) return
  // Old single-auth caches (no `accounts` key) cannot be merged account-wise.
  const isNewFormat = (raw: unknown): boolean =>
    isRecordValue(raw) && isRecordValue((raw as Record<string, unknown>).accounts)

  let result: { ok: boolean }
  if (existing && "auth" in existing) {
    if (isNewFormat(existing.auth)) {
      result = updateQuotaSection(
        "auth",
        (disk) => applyCacheDiff(parseCache(isRecordValue(disk) ? disk : {}), prev, cache),
        { configPath: combinedPath },
      )
    } else {
      result = updateQuotaSection("auth", () => cache, { configPath: combinedPath })
    }
  } else {
    const legacy = parseCacheText(readQuotaFileText(legacyPath))
    if (legacy && isNewFormat(legacy)) {
      result = updateQuotaSection(
        "auth",
        () => migrateLegacy(legacy, prev, cache),
        { configPath: combinedPath },
      )
    } else {
      result = updateQuotaSection("auth", () => cache, { configPath: combinedPath })
    }
    if (!result.ok) return
    if (legacy) removeLegacyFile(legacyPath)
  }
}

/**
 * First write that folds a legacy standalone auth file into the combined file.
 * The legacy file is the snapshot this instance last read; applying the diff
 * onto it keeps old-cache accounts the caller may have added on top.
 */
function migrateLegacy(legacy: TokenCache, prev: TokenCache, mine: TokenCache): TokenCache {
  // The caller's `prev` may describe a state already read from the legacy file
  // (the usual case: load() read it). If the store had no legacy snapshot yet
  // (prev is empty, e.g. first fold from another format), fall back to the
  // legacy file itself so its accounts are preserved as base.
  const base = prev.accounts.cn.length === 0 && prev.accounts.intl.length === 0 && legacy.accounts.cn.length > 0
    ? legacy
    : prev
  return applyCacheDiff(legacy, base, mine)
}

/**
 * Apply `mine` (this instance's full current view) as a diff onto `base` (the
 * latest auth read inside the section writer) given `prev` (what this instance
 * last read). Only fields this instance actually changed are copied; stale
 * carried-over values never overwrite `base`. This makes concurrent writers
 * safe:
 *
 * - `activeId[site]` is used only when `mine` differs from `prev` (a switch
 *   made here); otherwise `base`'s value survives a stale write;
 * - an account in `prev` but not in `mine` was removed here, so it is dropped;
 *   an account only in `mine` was added here, so it is added;
 * - token fields are copied only when `mine` differs from `prev` for that
 *   account — a late refresh cannot resurrect an old token over a newer
 *   rotation, and a rotation already done by another writer is never undone;
 * - aliases follow the same "changed here" rule.
 */
function applyCacheDiff(base: TokenCache, prev: TokenCache, mine: TokenCache): TokenCache {
  const mergeSite = (site: Site): SiteAuth[] => {
    const prevById = new Map(prev.accounts[site].map((a) => [a.id, a]))
    const mineById = new Map(mine.accounts[site].map((a) => [a.id, a]))
    const result: SiteAuth[] = []
    for (const row of base.accounts[site]) {
      // Removed by this instance: present in prev, absent from mine.
      if (prevById.has(row.id) && !mineById.has(row.id)) continue
      const mineRow = mineById.get(row.id)
      if (!mineRow) { result.push(row); continue }
      const prevRow = prevById.get(row.id)
      let next: SiteAuth = row
      if (
        prevRow &&
        (prevRow.accessToken !== mineRow.accessToken ||
          prevRow.refreshToken !== mineRow.refreshToken ||
          prevRow.expiresAt !== mineRow.expiresAt)
      ) {
        // This instance changed this account's token. Commit it only when the
        // disk still holds the token this instance last saw (or the value we
        // are about to write). refreshToken identity — not expiresAt size —
        // decides, so a third party's newer rotation is never rolled back.
        // Adopt the whole row so metadata changes (enterpriseId, endpoints)
        // travel with the token.
        if (row.refreshToken === prevRow.refreshToken || row.refreshToken === mineRow.refreshToken) {
          next = mineRow
        }
      }
      result.push(next)
    }
    // Accounts added by this instance; never duplicate an id already on disk.
    for (const mineRow of mine.accounts[site]) {
      if (!prevById.has(mineRow.id) && !result.some((a) => a.id === mineRow.id)) {
        result.push(mineRow)
      }
    }
    return result
  }
  const activeId: Record<Site, string | null> = {
    cn: prev.activeId.cn !== mine.activeId.cn ? mine.activeId.cn : base.activeId.cn,
    intl: prev.activeId.intl !== mine.activeId.intl ? mine.activeId.intl : base.activeId.intl,
  }
  const aliases = { ...(base.aliases ?? {}) }
  const prevAliases = prev.aliases ?? {}
  const mineAliases = mine.aliases ?? {}
  for (const [id, alias] of Object.entries(mineAliases)) {
    if (prevAliases[id] !== alias) aliases[id] = alias
  }
  for (const id of Object.keys(prevAliases)) {
    // Remove only an alias this instance cleared AND that no other writer has
    // since changed — otherwise a late write would delete someone's new alias.
    if (!(id in mineAliases) && (base.aliases ?? {})[id] === prevAliases[id]) delete aliases[id]
  }
  return {
    accounts: { cn: mergeSite("cn"), intl: mergeSite("intl") },
    activeId,
    aliases,
  }
}

/** The currently active account for a site; callers never handle 1 vs N. */
export function activeAccount(cache: TokenCache, site: Site): SiteAuth | null {
  const id = cache.activeId[site]
  if (!id) return null
  return cache.accounts[site].find((a) => a.id === id) ?? null
}

/**
 * Store a refreshed credential without re-activating its account. A refresh
 * that lands after the user switched accounts must not flip `activeId` back,
 * and must not resurrect an account that was removed meanwhile.
 */
export function replaceAccountToken(cache: TokenCache, next: SiteAuth): TokenCache {
  const site: Site = next.id.startsWith("intl:") ? "intl" : "cn"
  const list = cache.accounts[site]
  const index = list.findIndex((a) => a.id === next.id)
  if (index === -1) return cache
  const updated = list.slice()
  updated[index] = next
  return { ...cache, accounts: { ...cache.accounts, [site]: updated } }
}

/** Store/replace an account for its site and make it active there. */
export function archive(cache: TokenCache, incoming: SiteAuth): TokenCache {
  const site: Site = incoming.id.startsWith("intl:") ? "intl" : "cn"
  const list = cache.accounts[site].filter((a) => a.id !== incoming.id)
  list.push(incoming)
  return {
    ...cache,
    accounts: { ...cache.accounts, [site]: list },
    activeId: { ...cache.activeId, [site]: incoming.id },
  }
}

export function needsRefresh(auth: SiteAuth, now: number): boolean {
  return now >= auth.expiresAt - 5 * 60_000
}

interface RefreshDeps {
  fetchImpl?: typeof fetch
  now?: () => number
}

/** Refresh via the proprietary REST endpoint; token pair rotates. */
export async function refreshSite(
  auth: SiteAuth,
  deps: RefreshDeps = {},
): Promise<SiteAuth> {
  const doFetch = deps.fetchImpl ?? fetch
  const now = deps.now ?? Date.now
  const url = `${auth.endpoint}/v2/plugin/auth/token/refresh`
  const res = await doFetch(url, {
    method: "POST",
    headers: refreshHeaders(auth),
    body: "{}",
  })
  const json = (await res.json()) as {
    code?: number
    msg?: string
    data?: {
      accessToken?: string
      refreshToken?: string
      expiresIn?: number
      refreshExpiresIn?: number
    }
  }
  if (json.code !== 0 || !json.data?.accessToken || !json.data?.refreshToken) {
    throw new Error(`refresh failed: code=${json.code ?? "?"} msg=${json.msg ?? "?"}`)
  }
  const t = now()
  return {
    ...auth,
    accessToken: json.data.accessToken,
    refreshToken: json.data.refreshToken,
    expiresAt: t + (json.data.expiresIn ?? 0) * 1000,
    refreshExpiresAt: t + (json.data.refreshExpiresIn ?? 0) * 1000,
  }
}

export interface TokenStore {
  get(site: Site): SiteAuth | null
  activeAccount(site: Site): SiteAuth | null
  ensureFresh(site: Site, accountId?: string): Promise<SiteAuth>
  archive(auth: SiteAuth): void
  /** Switch the active account inside one site. False when id is unknown or from another site. */
  selectAccount(site: Site, id: string): boolean
  /** Set or clear (empty string) an account's display alias. */
  renameAccount(site: Site, id: string, alias: string): boolean
  /** Remove an inactive account. The currently active account cannot be removed. */
  removeAccount(site: Site, id: string): boolean
  aliasOf(site: Site, id: string): string | null
  all(): TokenCache
  /** True when the last refresh for this site failed (in-memory only). */
  refreshFailed(site: Site): boolean
  /**
   * Re-read the persisted cache so a mutation made by another plugin instance
   * in the same process (the gateway's owner is shared across reloads) is
   * observed before the next request picks a credential.
   */
  reload(): void
}

const SHARED_STORE_KEY = Symbol.for("codebuddy-quota.token-store")

/**
 * Process-wide token store. The gateway is bound once per process and reused
 * across plugin reloads on globalThis, so a per-setup store would leave the
 * live proxy holding a stale snapshot after an in-process reload (account
 * switch / re-login) and keep billing the old credential. Everything that
 * touches credentials therefore goes through this one instance.
 */
export function sharedTokenStore(): TokenStore {
  const g = globalThis as unknown as Record<PropertyKey, TokenStore | undefined>
  if (!g[SHARED_STORE_KEY]) g[SHARED_STORE_KEY] = createTokenStore()
  return g[SHARED_STORE_KEY] as TokenStore
}

/** Drop the process-wide store. For tests only — the live plugin never calls it. */
export function resetSharedTokenStoreForTests(): void {
  const g = globalThis as unknown as Record<PropertyKey, TokenStore | undefined>
  delete g[SHARED_STORE_KEY]
}

interface StoreDeps extends RefreshDeps {
  fetchImpl?: typeof fetch
  now?: () => number
  persist?: (cache: TokenCache, prev: TokenCache) => void
  load?: () => TokenCache
  /**
   * Where to read the latest persisted state from. Production uses the cache
   * file; tests can return an in-memory snapshot. Defaults to `load` when both
   * are injected, preserving the in-memory test doubles' semantics.
   */
  readLatest?: () => TokenCache
}

/** In-memory store backed by the cache file; per-site single-flight refresh. */
export function createTokenStore(deps: StoreDeps = {}): TokenStore {
  let cache = deps.load ? deps.load() : readCache()
  // The last snapshot this instance read/wrote. Diffing against it lets
  // writeCache apply only what this instance changed, so concurrent writers
  // cannot undo each other's switches, removals or token rotations.
  let known: TokenCache = cache
  const persist = deps.persist ?? ((c: TokenCache, prev: TokenCache) => writeCache(c, undefined, undefined, prev))
  // Latest persisted state. Injected loaders keep the old in-memory semantics;
  // production re-reads the file so a switch from another instance is observed.
  const readLatest = (): TokenCache => deps.readLatest ? deps.readLatest() : deps.load ? cache : readCache()
  const inFlight: Record<string, Promise<SiteAuth>> = {}
  const refreshErrors: Record<string, boolean> = {}
  // Refresh cooldown is per account: a refresh of A must not suppress the
  // refresh B needs right after a switch.
  const lastRefreshAt: Record<string, number> = {}
  const nowOf = deps.now ?? Date.now

  const save = () => {
    persist(cache, known)
    known = cache
  }

  return {
    get: (site) => activeAccount(cache, site),
    activeAccount: (site) => activeAccount(cache, site),
    all: () => cache,
    reload: () => {
      // With an explicit loader (tests, or an injected file reader), re-run it;
      // production uses the default readCache() on disk.
      cache = deps.readLatest ? deps.readLatest() : deps.load ? deps.load() : readCache()
      known = cache
    },
    archive: (auth) => {
      cache = archive(cache, auth)
      // A freshly stored credential (login or a successful refresh) makes any
      // prior refresh failure stale. Clear it so the site reads as available
      // again and the amber "needs login" dot disappears.
      const site: Site = auth.id.startsWith("intl:") ? "intl" : "cn"
      refreshErrors[`${site}:${auth.id}`] = false
      delete lastRefreshAt[`${site}:${auth.id}`]
      save()
    },
    selectAccount: (site, id) => {
      if (!cache.accounts[site].some((a) => a.id === id)) return false
      if (cache.activeId[site] === id) return true
      cache = { ...cache, activeId: { ...cache.activeId, [site]: id } }
      save()
      return true
    },
    renameAccount: (site, id, alias) => {
      if (!cache.accounts[site].some((a) => a.id === id)) return false
      const aliases = { ...(cache.aliases ?? {}) }
      if (alias) aliases[id] = alias
      else delete aliases[id]
      cache = { ...cache, aliases }
      save()
      return true
    },
    removeAccount: (site, id) => {
      if (cache.activeId[site] === id) return false
      const list = cache.accounts[site]
      if (!list.some((a) => a.id === id)) return false
      const aliases = { ...(cache.aliases ?? {}) }
      delete aliases[id]
      cache = {
        ...cache,
        accounts: { ...cache.accounts, [site]: list.filter((a) => a.id !== id) },
        aliases,
      }
      save()
      return true
    },
    aliasOf: (site, id) => {
      const expected = site === "intl" ? "intl:" : "cn:"
      return id.startsWith(expected) ? ((cache.aliases ?? {})[id] ?? null) : null
    },
    refreshFailed: (site) => {
      const id = cache.activeId[site]
      return id ? (refreshErrors[`${site}:${id}`] ?? false) : false
    },
    ensureFresh: (site, accountId) => {
      // Re-read storage unless a loader was injected (test doubles keep their
      // own in-memory state); production sees an account switch made by
      // another store instance in the same process.
      cache = readLatest()
      known = cache
      // An explicit accountId targets a non-active account (e.g. startup
      // check-in across all accounts); without it, use the site's active one.
      const current = accountId
        ? (cache.accounts[site].find((a) => a.id === accountId) ?? null)
        : activeAccount(cache, site)
      if (!current) return Promise.reject(new Error(`no account for ${site}`))
      if (!needsRefresh(current, nowOf())) return Promise.resolve(current)
      // Cooldown: a short-TTL token that is already inside the 5-minute window
      // must not be refreshed again on every request right after a refresh —
      // but never hand back a token that has actually expired.
      const key = `${site}:${current.id}`
      if (
        lastRefreshAt[key] !== undefined &&
        nowOf() - lastRefreshAt[key]! < 60_000 &&
        nowOf() < current.expiresAt
      ) {
        return Promise.resolve(current)
      }
      // Single-flight per (site, account): a refresh started for account A
      // must never be reused after the active account switched to B, and must
      // not publish A's token under B's name.
      const existing = inFlight[key]
      if (existing) return existing
      const task = refreshSite(current, deps)
        .then((next) => {
          // Re-read before writing: another instance may have switched accounts
          // (or removed A) while the refresh was in flight. Merge the rotated
          // token into the *latest* state and never change activeId.
          cache = readLatest()
          known = cache
          const merged = replaceAccountToken(cache, next)
          if (merged !== cache) {
            cache = merged
            save()
          }
          refreshErrors[key] = false
          lastRefreshAt[key] = nowOf()
          return next
        })
        .catch((error) => {
          refreshErrors[key] = true
          throw error
        })
        .finally(() => {
          delete inFlight[key]
        })
      inFlight[key] = task
      return task
    },
  }
}
