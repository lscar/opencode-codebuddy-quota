import type { CheckinState, RateLimitInfo, Site, SiteInfo } from "../shared"
import type { CatalogModel } from "./catalog"
import type { ModelMapping, QuotaConfig, WriteConfigResult } from "./config"
import { createLoginGate, type LoginGate } from "./login-gate"
import { getAuthState, openBrowser, pollToken, type SiteAuth } from "./login"
import { unmappedModels } from "./model-info"
import type { ModelsDevCatalog } from "./pricing"
import { SUPPORTED_CATALOG_VERSION, type CatalogReadResult, type CatalogStatus } from "./models-dev"
import { resolveSite } from "./site-select"
import { siteInfo } from "./site-state"
import type { TokenStore } from "./token-store"
import type { RateLimitStore } from "./rate-limit-store"
import type { QuotaSource, Reading } from "./quota-source"
import { localDate } from "./checkin-record"
import type { CheckinSource } from "./checkin-source"
import { toCheckinState, toWireReading, type WireReading } from "./wire"

/** Snapshot readers tolerate a hand-edited config: only valid values pass through. */
const validMinutes = (v: unknown, fallback: number): number =>
  typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 30 ? v : fallback
const validBool = (v: unknown, fallback: boolean): boolean =>
  typeof v === "boolean" ? v : fallback

/** The handlers the plugin registers over RPC. */
export interface RpcHandlers {
  read(input: unknown, context: { signal: AbortSignal }): Promise<WireReading>
  login(input: unknown): Promise<{ ok: boolean; error: string | null }>
  config(): Promise<{ refreshMinutes: number; overwrite_config: boolean; auto_activities: boolean }>
  setConfig(input: unknown): Promise<{ ok: boolean; refreshMinutes: number; overwrite_config: boolean; auto_activities: boolean; error: string | null }>
  setModelMapping(input: unknown): Promise<{ ok: boolean; error: string | null }>
  setModelExcluded(input: unknown): Promise<{ ok: boolean; error: string | null }>
  listUnmapped(input: unknown): Promise<{ models: Array<{ id: string; name: string }> }>
  listModels(): Promise<{
    models: Array<{
      id: string
      name: string
      mapped: boolean
      excluded: boolean
      provider: string | null
      providerName: string | null
    }>
  }>
  listModelsDev(): Promise<{
    catalogStatus: CatalogStatus
    supportedCatalogVersion: string
    catalogVersion: string | null
    providers: Array<{ id: string; name: string; models: Array<{ id: string; name: string }> }>
  }>
  checkinClaim(input: unknown): Promise<{ ok: boolean; alreadyCheckedIn: boolean; credit: number; error: string | null }>
  listAccounts(): Promise<{ sites: SiteInfo[] }>
  switchAccount(input: unknown): Promise<{ ok: boolean; error: string | null }>
  renameAccount(input: unknown): Promise<{ ok: boolean; label: string; error: string | null }>
  removeAccount(input: unknown): Promise<{ ok: boolean; error: string | null }>
}

export interface HandlerDeps {
  store: TokenStore
  source: QuotaSource
  log: (message: string) => void
  /** Injectable login step returning the new credential; defaults to browser flow. */
  performLogin?: (site: Site) => Promise<SiteAuth>
  /** Injectable gate; defaults to per-site single-flight. */
  loginGate?: LoginGate
  /**
   * Best-effort hook run after a successful login so the freshly added account
   * can re-import its provider models. A failure here never fails the login.
   */
  afterLogin?: (site: Site) => Promise<void>
  /** Called after any change of the active account (switch, login, removal) so
   * account-keyed caches (models, catalog) can be dropped. Never fails the caller. */
  onAccountChange?: (site: Site) => void
  /** Background refresh interval in minutes; optional so existing callers need not set it. */
  refreshMinutes?: number
  /** Boot-time `overwrite_config` from the user's config; reported by `config`. */
  overwriteConfig?: boolean
  /** Best-effort source of model-level rate limits; absent yields an empty list. */
  rateLimitStore?: RateLimitStore
  /** Persist refresh_minutes + overwrite_config + auto_activities in one atomic write. */
  setSettings?: (refreshMinutes: number, overwriteConfig: boolean, autoActivities: boolean) => WriteConfigResult
  /** Persist one model mapping; absent makes `setModelMapping` report failure. */
  setModelMapping?: (codebuddyId: string, mapping: ModelMapping) => WriteConfigResult
  /** Persist a model's excluded flag; absent makes `setModelExcluded` report failure. */
  setModelExcluded?: (codebuddyId: string, excluded: boolean) => WriteConfigResult
  /** Cached CodeBuddy catalog per site (filled by the models source); absent yields no unmapped models. */
  getCatalog?: (site: Site) => readonly CatalogModel[] | null
  /** Reads the models.dev catalog for the mapping picker; absent yields no providers. */
  readModelsDevCatalog?: () => ModelsDevCatalog | null
  /** Reads the catalog together with its status/version for the settings page. */
  readCatalogStatus?: () => CatalogReadResult
  /** Current config (for the unmapped-model check); absent means every catalog model is treated as unmapped. */
  loadConfig?: () => QuotaConfig
  /** Check-in status + claim source; absent makes `checkin` null and claims unavailable. */
  checkin?: CheckinSource
  /** Read the persisted "already checked in today" record for the active account. */
  checkinRecord?: () => { isChecked(accountId: string, date: string): boolean }
}

/**
 * Build the RPC handlers. Kept free of Plugin/Context so the wiring —
 * site selection persistence, post-refresh cache snapshot, login single-flight —
 * can be asserted without starting a real proxy or touching the disk.
 */
export function makeRpcHandlers(deps: HandlerDeps): RpcHandlers {
  const gate = deps.loginGate ?? createLoginGate()
  // Returns the new credential; the handler archives it on success so the
  // write is part of the tested assembly, not hidden in the login step.
  const performLogin =
    deps.performLogin ??
    (async (site) => {
      const { state, authUrl } = await getAuthState(site)
      openBrowser(authUrl)
      return pollToken(site, state)
    })

  return {
    async read(input, context) {
      const requested = (input as { site?: Site } | undefined)?.site
      const site = resolveSite(deps.store, requested, (m) => deps.log(m))
      const reading: Reading = await deps.source.read(site, context.signal)
      // Read the cache AFTER the refresh so a rotated token cannot leave a
      // stale "needs login" tag next to freshly returned numbers.
      const state = deps.store.all()
      // List only the current account's limits: the same (site, model) can be
      // limited for one account and fine for another. Project to the wire shape
      // so `additionalProperties:false` in the schema stays satisfied (the store
      // also keeps retryAfter/at internally). `site` stays on the wire for
      // schema compatibility; `accountId` is the new ownership field.
      const activeId = state.activeId[site] ?? ""
      const rateLimits: RateLimitInfo[] = (deps.rateLimitStore?.list(site, activeId) ?? []).map(
        ({ site: s, accountId, model, message, unlockAt }) => ({ site: s, accountId, model, message, unlockAt }),
      )
      // A check-in failure must never take down the quota read. The source's
      // normal path does not throw, but toCheckinState or an injected fake may.
      let checkin: CheckinState | null = null
      if (deps.checkin) {
        try {
          const cr = await deps.checkin.read(site, context.signal)
          const auth = deps.store.get(site)
          const recorded = auth && deps.checkinRecord
            ? deps.checkinRecord().isChecked(auth.id, localDate(Date.now()))
            : false
          checkin = toCheckinState(cr, recorded)
        } catch (error) {
          deps.log(`checkin state failed: ${String((error as Error)?.message ?? error)}`)
        }
      }
      return toWireReading(
        reading,
        { site, sites: siteInfo(state, (s) => deps.store.refreshFailed(s), (s, id) => deps.store.aliasOf(s, id)).sites },
        rateLimits,
        checkin,
      )
    },
    async config() {
      // Read from disk every call, and validate: a boot scalar or a hand-edited
      // file must never surface an illegal value to the UI.
      const cfg = deps.loadConfig?.()
      return {
        refreshMinutes: validMinutes(cfg?.refresh_minutes, deps.refreshMinutes ?? 10),
        overwrite_config: validBool(cfg?.overwrite_config, deps.overwriteConfig ?? false),
        auto_activities: validBool(cfg?.auto_activities, true),
      }
    },
    async setConfig(input) {
      const { refreshMinutes: value, overwrite_config, auto_activities } = (input ?? {}) as {
        refreshMinutes?: unknown; overwrite_config?: unknown; auto_activities?: unknown
      }
      // Disk is authoritative for the field this call does not touch: a caller
      // changing only the switch cannot clobber a concurrently written interval.
      const disk = deps.loadConfig?.()
      const prevRefresh = validMinutes(disk?.refresh_minutes, deps.refreshMinutes ?? 10)
      const prevOverwrite = validBool(disk?.overwrite_config, deps.overwriteConfig ?? false)
      const prevAuto = validBool(disk?.auto_activities, true)
      const hasRefresh = value !== undefined
      const hasOverwrite = overwrite_config !== undefined
      const hasAuto = auto_activities !== undefined
      // Nothing to change: avoid a pointless full-file rewrite of the user's
      // config (an empty object is schema-legal now that both fields are optional).
      if (!hasRefresh && !hasOverwrite && !hasAuto) {
        return {
          ok: true, refreshMinutes: prevRefresh, overwrite_config: prevOverwrite,
          auto_activities: prevAuto, error: null,
        }
      }
      // Validate the fields actually supplied. The host checks the schema, but
      // a caller that skips it must not reach a 0ms timer or write a bad value.
      if (hasRefresh && (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 30)) {
        return {
          ok: false, refreshMinutes: prevRefresh, overwrite_config: prevOverwrite,
          auto_activities: prevAuto, error: "refresh_minutes must be an integer from 1 to 30",
        }
      }
      if (hasOverwrite && typeof overwrite_config !== "boolean") {
        return {
          ok: false, refreshMinutes: prevRefresh, overwrite_config: prevOverwrite,
          auto_activities: prevAuto, error: "overwrite_config must be a boolean",
        }
      }
      if (hasAuto && typeof auto_activities !== "boolean") {
        return {
          ok: false, refreshMinutes: prevRefresh, overwrite_config: prevOverwrite,
          auto_activities: prevAuto, error: "auto_activities must be a boolean",
        }
      }
      const nextRefresh = hasRefresh ? (value as number) : prevRefresh
      const nextOverwrite = hasOverwrite ? (overwrite_config as boolean) : prevOverwrite
      const nextAuto = hasAuto ? (auto_activities as boolean) : prevAuto
      // One read→mutate→write persists the caller's single change; the untouched
      // field is carried forward from the disk snapshot, never from a stale UI.
      const result = deps.setSettings?.(nextRefresh, nextOverwrite, nextAuto)
        ?? { ok: false, error: "settings editing is unavailable" }
      return {
        ok: result.ok,
        refreshMinutes: result.ok ? nextRefresh : prevRefresh,
        overwrite_config: result.ok ? nextOverwrite : prevOverwrite,
        auto_activities: result.ok ? nextAuto : prevAuto,
        error: result.ok ? null : (result.error ?? "could not write the config"),
      }
    },
    async setModelMapping(input) {
      const { codebuddyId, provider, model } = (input ?? {}) as {
        codebuddyId?: string; provider?: string; model?: string
      }
      if (!codebuddyId || !provider || !model) {
        return { ok: false, error: "codebuddyId, provider and model are all required" }
      }
      const result = deps.setModelMapping?.(codebuddyId, { provider, model })
        ?? { ok: false, error: "settings editing is unavailable" }
      return { ok: result.ok, error: result.ok ? null : (result.error ?? "could not write the config") }
    },
    async setModelExcluded(input) {
      const { codebuddyId, excluded } = (input ?? {}) as {
        codebuddyId?: string; excluded?: unknown
      }
      if (!codebuddyId || typeof excluded !== "boolean") {
        return { ok: false, error: "codebuddyId and a boolean excluded are required" }
      }
      const result = deps.setModelExcluded?.(codebuddyId, excluded)
        ?? { ok: false, error: "settings editing is unavailable" }
      return { ok: result.ok, error: result.ok ? null : (result.error ?? "could not write the config") }
    },
    async listUnmapped(input) {
      const site = (input as { site?: Site } | undefined)?.site ?? "cn"
      const catalog = deps.getCatalog?.(site) ?? []
      const config = deps.loadConfig?.()
      if (!config) return { models: [] }
      return { models: unmappedModels(catalog, config) }
    },
    async listModels() {
      const config = deps.loadConfig?.()
      if (!config) return { models: [] }
      // getCatalog already carries the CLI-allowlisted (usable) models per site.
      // Merge cn then intl, keeping the first name on id collisions.
      // Guard excluded_models: a hand-edited file could carry a non-array here.
      const excluded = Array.isArray(config.excluded_models) ? config.excluded_models : []
      const seen = new Set<string>()
      const models: Array<{
        id: string
        name: string
        mapped: boolean
        excluded: boolean
        provider: string | null
        providerName: string | null
      }> = []
      const catalog = deps.readModelsDevCatalog?.() ?? null
      for (const site of ["cn", "intl"] as Site[]) {
        for (const m of deps.getCatalog?.(site) ?? []) {
          if (seen.has(m.id)) continue
          seen.add(m.id)
          const provider = Object.hasOwn(config.models, m.id) ? config.models[m.id].provider : null
          models.push({
            id: m.id,
            name: m.name,
            mapped: Object.hasOwn(config.models, m.id),
            excluded: excluded.includes(m.id),
            provider,
            providerName: provider ? catalog?.[provider]?.name ?? null : null,
          })
        }
      }
      // Sorted by id ascending: the settings list and the config file then show
      // the same order, so the two views never disagree.
      models.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      return { models }
    },
    async listModelsDev() {
      const read = deps.readCatalogStatus?.()
      const catalog = read?.catalog ?? null
      const providers = Object.entries(catalog ?? {})
        .map(([id, entry]) => ({
          id,
          name: entry.name ?? id,
          models: Object.entries(entry.models ?? {})
            .map(([modelId, model]) => ({ id: modelId, name: model.name ?? modelId }))
            .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
        }))
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      return {
        catalogStatus: read?.status ?? "unreadable",
        supportedCatalogVersion: SUPPORTED_CATALOG_VERSION,
        catalogVersion: read?.catalogVersion ?? null,
        providers,
      }
    },
    async login(input) {
      const site = (input as { site: Site }).site
      return gate.run(site, async () => {
        try {
          const auth = await performLogin(site)
          deps.store.archive(auth)
          // A read before login likely armed the 30s failure cooldown. Clear it
          // so the GUI's post-login refresh retries upstream with the new token
          // immediately instead of replaying the old "needs login" verdict.
          deps.source.clearFailure(site)
          // The account behind the check-in status may have changed (re-login or
          // adding a second account); a cached reading from the old account must
          // not be presented as the new one's.
          deps.checkin?.reset(site)
          // Models are entitled per account: drop the catalog cache so the next
          // read uses this account, not whatever the previous one had.
          deps.onAccountChange?.(site)
          deps.log(`${site} login complete`)
          // Re-import this account's models: a login after startup is the moment
          // a previously missing site becomes importable. Fire-and-forget — the
          // registry/catalog fetch can take tens of seconds, and a best-effort
          // re-import must neither block the login response nor fail it.
          if (deps.afterLogin) {
            void deps.afterLogin(site).catch((error) => {
              deps.log(`${site} post-login model re-import failed: ${String((error as Error)?.message ?? error)}`)
            })
          }
          return { ok: true, error: null }
        } catch (error) {
          const message = String((error as Error)?.message ?? error)
          deps.log(`${site} login failed: ${message}`)
          return { ok: false, error: message }
        }
      })
    },
    async checkinClaim(input) {
      const { site } = (input ?? {}) as { site?: Site }
      if (site !== "cn" && site !== "intl") {
        return { ok: false, alreadyCheckedIn: false, credit: 0, error: "site is required" }
      }
      if (!deps.checkin) {
        return { ok: false, alreadyCheckedIn: false, credit: 0, error: "check-in is unavailable" }
      }
      try {
        const result = await deps.checkin.claim(site)
        if (!result.ok) {
          return { ok: false, alreadyCheckedIn: false, credit: 0, error: null }
        }
        // Check-in credits land on the account balance. Drop the 30s quota
        // cache so the GUI's post-claim refresh sees the credited total.
        deps.source.clearFailure(site)
        return { ok: true, alreadyCheckedIn: result.alreadyCheckedIn, credit: result.credit, error: null }
      } catch (error) {
        const message = String((error as Error)?.message ?? error)
        deps.log(`${site} checkin claim failed: ${message}`)
        return { ok: false, alreadyCheckedIn: false, credit: 0, error: message }
      }
    },
    async listAccounts() {
      // Re-read the persisted cache first: a switch made by another plugin
      // instance (the store is shared across reloads) lands on disk, and the
      // dialog calls this right after switchAccount to repaint the active tag.
      deps.store.reload()
      const state = deps.store.all()
      return {
        sites: siteInfo(state, (s) => deps.store.refreshFailed(s), (s, id) => deps.store.aliasOf(s, id)).sites,
      }
    },
    async switchAccount(input) {
      const { site, id } = (input ?? {}) as { site?: Site; id?: string }
      if ((site !== "cn" && site !== "intl") || typeof id !== "string" || !id) {
        return { ok: false, error: "site and id are required" }
      }
      if (!deps.store.selectAccount(site, id)) {
        return { ok: false, error: "no such account" }
      }
      // Both caches are keyed by the old account: drop them so the next read
      // fetches the newly active account instead of replaying stale numbers.
      deps.source.clearFailure(site)
      deps.checkin?.reset(site)
      deps.onAccountChange?.(site)
      deps.log(`${site} switched to ${id}`)
      // The switched account can have a different entitlement/model list.
      // Fire-and-forget, mirroring the post-login re-import; never fail the
      // switch response if the catalog refresh has a problem.
      if (deps.afterLogin) {
        void deps.afterLogin(site).catch((error) => {
          deps.log(`${site} post-switch model re-import failed: ${String((error as Error)?.message ?? error)}`)
        })
      }
      return { ok: true, error: null }
    },
    async renameAccount(input) {
      const { site, id, label } = (input ?? {}) as { site?: Site; id?: string; label?: string }
      if ((site !== "cn" && site !== "intl") || typeof id !== "string" || !id || typeof label !== "string") {
        return { ok: false, label: "", error: "site, id and label are required" }
      }
      if (!deps.store.renameAccount(site, id, label)) {
        return { ok: false, label, error: "no such account" }
      }
      return { ok: true, label, error: null }
    },
    async removeAccount(input) {
      const { site, id } = (input ?? {}) as { site?: Site; id?: string }
      if ((site !== "cn" && site !== "intl") || typeof id !== "string" || !id) {
        return { ok: false, error: "site and id are required" }
      }
      if (deps.store.all().activeId[site] === id) {
        return { ok: false, error: "active account cannot be removed" }
      }
      if (!deps.store.removeAccount(site, id)) {
        return { ok: false, error: "no such account" }
      }
      deps.source.clearFailure(site)
      deps.checkin?.reset(site)
      deps.onAccountChange?.(site)
      deps.log(`${site} removed ${id}`)
      return { ok: true, error: null }
    },
  }
}
