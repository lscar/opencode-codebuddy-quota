import type { CheckinState, RateLimitInfo, Site, SiteInfo, TravelState } from "../shared"
import type { CatalogModel } from "./catalog"
import { DEFAULT_CONFIG, type ModelMapping, type QuotaConfig, type WriteConfigResult } from "./config"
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
import type { TravelSource } from "./travel-source"
import { toCheckinState, toTravelState, toWireReading, type WireReading } from "./wire"

/** Snapshot readers tolerate a hand-edited config: only valid values pass through. */
const validMinutes = (v: unknown, fallback: number): number =>
  typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 30 ? v : fallback
const validBool = (v: unknown, fallback: boolean): boolean =>
  typeof v === "boolean" ? v : fallback
const isLimitK = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 20000
const validLimitK = (v: unknown, fallback: number): number => isLimitK(v) ? v : fallback
const LIMIT_ERROR = "model limits must be integers from 1 to 20000 and output <= context"

/**
 * Resolve the displayed account for a site. Only an id owned by this site is
 * honored; anything else falls back to the active account, so a stale or
 * cross-site `accountId` never reads another site's credentials.
 */
function resolveAccountId(
  state: { accounts: Record<Site, Array<{ id: string }>>; activeId: Record<Site, string | null> },
  site: Site,
  requested: unknown,
): string {
  if (
    typeof requested === "string" &&
    requested.startsWith(`${site}:`) &&
    state.accounts[site].some((a) => a.id === requested)
  ) {
    return requested
  }
  return state.activeId[site] ?? ""
}

/** The handlers the plugin registers over RPC. */
export interface RpcHandlers {
  read(input: unknown, context: { signal: AbortSignal }): Promise<WireReading>
  login(input: unknown): Promise<{ ok: boolean; error: string | null }>
  config(): Promise<{ refreshMinutes: number; overwrite_config: boolean; auto_activities: boolean; contextK: number; outputK: number }>
  setConfig(input: unknown): Promise<{ ok: boolean; refreshMinutes: number; overwrite_config: boolean; auto_activities: boolean; contextK: number; outputK: number; error: string | null }>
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
  travelClaim(input: unknown): Promise<{ ok: boolean; credit: number; error: string | null }>
  travelDepart(input: unknown): Promise<{ ok: boolean; error: string | null }>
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
  /**
   * Best-effort hook run after a successful settings write that supplied model
   * limits: limits change what `buildModels` writes, so the provider models are
   * re-imported immediately instead of waiting for the next startup. A failure
   * here never fails the setConfig response.
   */
  afterSettingsChange?: () => Promise<void>
  /** Called after any change of the active account (switch, login, removal) so
   * account-keyed caches (models, catalog) can be dropped. Never fails the caller. */
  onAccountChange?: (site: Site) => void
  /** Background refresh interval in minutes; optional so existing callers need not set it. */
  refreshMinutes?: number
  /** Boot-time `overwrite_config` from the user's config; reported by `config`. */
  overwriteConfig?: boolean
  /** Best-effort source of model-level rate limits; absent yields an empty list. */
  rateLimitStore?: RateLimitStore
  /** Persist settings and optional model limits in one atomic write. */
  setSettings?: (refreshMinutes: number, overwriteConfig: boolean, autoActivities: boolean, contextK?: number, outputK?: number) => WriteConfigResult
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
  /** Read the persisted "already checked in today" record for the displayed account. */
  checkinRecord?: () => { isChecked(accountId: string, date: string): boolean }
  /** Travel status + claim/depart source; absent makes `travel` null and travel handlers unavailable. */
  travel?: TravelSource
  /** Read the persisted "already claimed today" record for the displayed account. */
  travelRecord?: () => { isClaimedToday(accountId: string, date: string): boolean }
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
      const { site: requested, accountId: requestedAccount } = (input ?? {}) as {
        site?: Site; accountId?: unknown
      }
      const site = resolveSite(deps.store, requested)
      const state = deps.store.all()
      const accountId = resolveAccountId(state, site, requestedAccount)
      const reading: Reading = await deps.source.read(site, context.signal, accountId)
      // Read the cache AFTER the refresh so a rotated token (ensureFresh
      // reassigns the store cache) cannot leave a stale "needs login" tag
      // next to freshly returned numbers.
      const freshState = deps.store.all()
      // List only the current account's limits: the same (site, model) can be
      // limited for one account and fine for another. Project to the wire shape
      // so `additionalProperties:false` in the schema stays satisfied (the store
      // also keeps retryAfter/at internally). `site` stays on the wire for
      // schema compatibility; `accountId` is the new ownership field.
      const rateLimits: RateLimitInfo[] = (deps.rateLimitStore?.list(site, accountId) ?? []).map(
        ({ site: s, accountId, model, message, unlockAt }) => ({ site: s, accountId, model, message, unlockAt }),
      )
      // A check-in failure must never take down the quota read. The source's
      // normal path does not throw, but toCheckinState or an injected fake may.
      let checkin: CheckinState | null = null
      if (deps.checkin) {
        try {
          const cr = await deps.checkin.read(site, context.signal, accountId)
          const recorded = deps.checkinRecord
            ? deps.checkinRecord().isChecked(accountId, localDate(Date.now()))
            : false
          checkin = toCheckinState(cr, recorded)
        } catch (error) {
          deps.log(`checkin state failed: ${String((error as Error)?.message ?? error)}`)
        }
      }
      // Same isolation as check-in: a travel failure must never take down the
      // quota read, and the local claimed mark must belong to the displayed account.
      let travel: TravelState | null = null
      if (deps.travel) {
        try {
          const claimedToday = deps.travelRecord?.().isClaimedToday(accountId, localDate(Date.now())) ?? false
          const tr = await deps.travel.read(site, context.signal, accountId)
          travel = toTravelState(tr, claimedToday)
        } catch (error) {
          deps.log(`travel state failed: ${String((error as Error)?.message ?? error)}`)
        }
      }
      return toWireReading(
        reading,
        { site, sites: siteInfo(freshState, (s) => deps.store.refreshFailed(s), (s, id) => deps.store.aliasOf(s, id)).sites },
        rateLimits,
        checkin,
        travel,
      )
    },
    async config() {
      // Read from disk every call, and validate: a boot scalar or a hand-edited
      // file must never surface an illegal value to the UI.
      const cfg = deps.loadConfig?.()
      const contextK = validLimitK(cfg?.model_context_k, DEFAULT_CONFIG.model_context_k)
      const outputK = Math.min(
        validLimitK(cfg?.model_output_k, DEFAULT_CONFIG.model_output_k),
        contextK,
      )
      return {
        refreshMinutes: validMinutes(cfg?.refresh_minutes, deps.refreshMinutes ?? 10),
        overwrite_config: validBool(cfg?.overwrite_config, deps.overwriteConfig ?? false),
        auto_activities: validBool(cfg?.auto_activities, true),
        contextK,
        outputK,
      }
    },
    async setConfig(input) {
      const {
        refreshMinutes: value, overwrite_config, auto_activities, contextK, outputK,
      } = (input ?? {}) as {
        refreshMinutes?: unknown; overwrite_config?: unknown; auto_activities?: unknown
        contextK?: unknown; outputK?: unknown
      }
      // Disk is authoritative for the fields this call does not touch: a caller
      // changing only the switch cannot clobber a concurrently written interval.
      const disk = deps.loadConfig?.()
      const diskContextK = validLimitK(disk?.model_context_k, DEFAULT_CONFIG.model_context_k)
      const prevRefresh = validMinutes(disk?.refresh_minutes, deps.refreshMinutes ?? 10)
      const prevOverwrite = validBool(disk?.overwrite_config, deps.overwriteConfig ?? false)
      const prevAuto = validBool(disk?.auto_activities, true)
      const prevContextK = diskContextK
      const prevOutputK = Math.min(
        validLimitK(disk?.model_output_k, DEFAULT_CONFIG.model_output_k),
        diskContextK,
      )
      const hasRefresh = value !== undefined
      const hasOverwrite = overwrite_config !== undefined
      const hasAuto = auto_activities !== undefined
      const hasContext = contextK !== undefined
      const hasOutput = outputK !== undefined
      // Nothing to change: avoid a pointless full-file rewrite of the user's
      // config (an empty object is schema-legal now that all fields are optional).
      if (!hasRefresh && !hasOverwrite && !hasAuto && !hasContext && !hasOutput) {
        return {
          ok: true, refreshMinutes: prevRefresh, overwrite_config: prevOverwrite,
          auto_activities: prevAuto, contextK: prevContextK, outputK: prevOutputK, error: null,
        }
      }
      // Validate the fields actually supplied. The host checks the schema, but
      // a caller that skips it must not reach a 0ms timer or write a bad value.
      const fail = (error: string) => ({
        ok: false, refreshMinutes: prevRefresh, overwrite_config: prevOverwrite,
        auto_activities: prevAuto, contextK: prevContextK, outputK: prevOutputK, error,
      })
      if (hasRefresh && (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 30)) {
        return fail("refresh_minutes must be an integer from 1 to 30")
      }
      if (hasOverwrite && typeof overwrite_config !== "boolean") {
        return fail("overwrite_config must be a boolean")
      }
      if (hasAuto && typeof auto_activities !== "boolean") {
        return fail("auto_activities must be a boolean")
      }
      const nextContextK = hasContext ? contextK : prevContextK
      const nextOutputK = hasOutput ? outputK : prevOutputK
      let resolvedContextK = prevContextK
      let resolvedOutputK = prevOutputK
      if (hasContext || hasOutput) {
        // Validate the resolved pair, not just the supplied field: lowering
        // context below the current output must also be rejected.
        if (!isLimitK(nextContextK) || !isLimitK(nextOutputK) || nextOutputK > nextContextK) {
          return fail(LIMIT_ERROR)
        }
        resolvedContextK = nextContextK
        resolvedOutputK = nextOutputK
      }
      const resolvedRefresh = hasRefresh ? (value as number) : prevRefresh
      const resolvedOverwrite = hasOverwrite ? (overwrite_config as boolean) : prevOverwrite
      const resolvedAuto = hasAuto ? (auto_activities as boolean) : prevAuto
      // One read→mutate→write persists the caller's single change; the untouched
      // fields are carried forward from the disk snapshot, never from a stale UI.
      const limitsSupplied = hasContext || hasOutput
      const result = deps.setSettings?.(
        resolvedRefresh, resolvedOverwrite, resolvedAuto,
        limitsSupplied ? resolvedContextK : undefined,
        limitsSupplied ? resolvedOutputK : undefined,
      ) ?? { ok: false, error: "settings editing is unavailable" }
      // A limits change alters what the provider write produces, so re-import
      // the models right away. Fire-and-forget like the post-login re-import:
      // the registry/catalog fetch can take tens of seconds and must neither
      // block this response nor surface as an unhandled rejection.
      if (result.ok && limitsSupplied && deps.afterSettingsChange) {
        void deps.afterSettingsChange().catch((error) => {
          deps.log(`post-settings model re-import failed: ${String((error as Error)?.message ?? error)}`)
        })
      }
      return {
        ok: result.ok,
        refreshMinutes: result.ok ? resolvedRefresh : prevRefresh,
        overwrite_config: result.ok ? resolvedOverwrite : prevOverwrite,
        auto_activities: result.ok ? resolvedAuto : prevAuto,
        contextK: result.ok ? resolvedContextK : prevContextK,
        outputK: result.ok ? resolvedOutputK : prevOutputK,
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
          deps.source.clearFailure(site, auth.id)
          // The account behind the activity statuses may have changed (re-login or
          // adding a second account); a cached reading from the old account must
          // not be presented as the new one's.
          deps.checkin?.reset(site, auth.id)
          deps.travel?.reset(site, auth.id)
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
      const { site, accountId: requested } = (input ?? {}) as { site?: Site; accountId?: unknown }
      if (site !== "cn" && site !== "intl") {
        return { ok: false, alreadyCheckedIn: false, credit: 0, error: "site is required" }
      }
      if (!deps.checkin) {
        return { ok: false, alreadyCheckedIn: false, credit: 0, error: "check-in is unavailable" }
      }
      const accountId = resolveAccountId(deps.store.all(), site, requested)
      try {
        const result = await deps.checkin.claim(site, accountId)
        if (!result.ok) {
          return { ok: false, alreadyCheckedIn: false, credit: 0, error: null }
        }
        // Check-in credits land on the account balance. Drop the 30s quota
        // cache for this account so the GUI's post-claim refresh sees the total.
        deps.source.clearFailure(site, accountId)
        return { ok: true, alreadyCheckedIn: result.alreadyCheckedIn, credit: result.credit, error: null }
      } catch (error) {
        const message = String((error as Error)?.message ?? error)
        deps.log(`${site} checkin claim failed: ${message}`)
        return { ok: false, alreadyCheckedIn: false, credit: 0, error: message }
      }
    },
    async travelClaim(input) {
      const { site, accountId: requested } = (input ?? {}) as { site?: Site; accountId?: unknown }
      if (site !== "cn" && site !== "intl") {
        return { ok: false, credit: 0, error: "site is required" }
      }
      if (!deps.travel) {
        return { ok: false, credit: 0, error: "travel is unavailable" }
      }
      const accountId = resolveAccountId(deps.store.all(), site, requested)
      try {
        const result = await deps.travel.claim(site, accountId)
        if (!result.ok) {
          deps.log(`${site} travel claim failed: ${result.error ?? "unknown"}`)
          return { ok: false, credit: 0, error: result.error }
        }
        // A claim credits the account balance; drop its quota cache so the GUI
        // sees the credited total on the next read.
        deps.source.clearFailure(site, accountId)
        return { ok: true, credit: result.credit, error: null }
      } catch (error) {
        const message = String((error as Error)?.message ?? error)
        deps.log(`${site} travel claim failed: ${message}`)
        return { ok: false, credit: 0, error: message }
      }
    },
    async travelDepart(input) {
      const { site, accountId: requested } = (input ?? {}) as { site?: Site; accountId?: unknown }
      if (site !== "cn" && site !== "intl") {
        return { ok: false, error: "site is required" }
      }
      if (!deps.travel) {
        return { ok: false, error: "travel is unavailable" }
      }
      const accountId = resolveAccountId(deps.store.all(), site, requested)
      try {
        const result = await deps.travel.depart(site, accountId)
        return { ok: result.ok, error: result.error }
      } catch (error) {
        const message = String((error as Error)?.message ?? error)
        deps.log(`${site} travel depart failed: ${message}`)
        return { ok: false, error: message }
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
      // The catalog cache is still keyed by the previous account: drop it so
      // the next read uses the newly active account's entitlements. The quota,
      // check-in and travel caches are account-scoped and stay independent.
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
      deps.source.clearFailure(site, id)
      deps.checkin?.reset(site, id)
      deps.travel?.reset(site, id)
      deps.onAccountChange?.(site)
      deps.log(`${site} removed ${id}`)
      return { ok: true, error: null }
    },
  }
}
