import type { RateLimitInfo, Site } from "../shared"
import type { CatalogModel } from "./catalog"
import type { ModelMapping, QuotaConfig, WriteConfigResult } from "./config"
import { createLoginGate, type LoginGate } from "./login-gate"
import { getAuthState, openBrowser, pollToken, type SiteAuth } from "./login"
import { unmappedModels } from "./model-info"
import type { ModelsDevCatalog } from "./pricing"
import { resolveSite } from "./site-select"
import { siteInfo } from "./site-state"
import type { TokenStore } from "./token-store"
import type { RateLimitStore } from "./rate-limit-store"
import type { QuotaSource, Reading } from "./quota-source"
import { toWireReading, type WireReading } from "./wire"

/** The handlers the plugin registers over RPC. */
export interface RpcHandlers {
  read(input: unknown, context: { signal: AbortSignal }): Promise<WireReading>
  login(input: unknown): Promise<{ ok: boolean; error: string | null }>
  config(): Promise<{ refreshMinutes: number }>
  setConfig(input: unknown): Promise<{ ok: boolean; refreshMinutes: number; error: string | null }>
  setModelMapping(input: unknown): Promise<{ ok: boolean; error: string | null }>
  listUnmapped(input: unknown): Promise<{ models: Array<{ id: string; name: string }> }>
  listModelsDev(): Promise<{
    usedProviders: string[]
    providers: Array<{ id: string; models: Array<{ id: string; name: string }> }>
  }>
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
  /** Background refresh interval in minutes; optional so existing callers need not set it. */
  refreshMinutes?: number
  /** Best-effort source of model-level rate limits; absent yields an empty list. */
  rateLimitStore?: RateLimitStore
  /** Persist a new refresh interval; absent makes `setConfig` report failure. */
  setRefreshMinutes?: (value: number) => WriteConfigResult
  /** Persist one model mapping; absent makes `setModelMapping` report failure. */
  setModelMapping?: (codebuddyId: string, mapping: ModelMapping) => WriteConfigResult
  /** Cached CodeBuddy catalog per site (filled by the models source); absent yields no unmapped models. */
  getCatalog?: (site: Site) => readonly CatalogModel[] | null
  /** Reads the models.dev catalog for the mapping picker; absent yields no providers. */
  readModelsDevCatalog?: () => ModelsDevCatalog | null
  /** Current config (for the unmapped-model check); absent means every catalog model is treated as unmapped. */
  loadConfig?: () => QuotaConfig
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
      // Project to the 4-field wire shape so `additionalProperties:false` in the
      // RPC schema stays satisfied (the store also keeps retryAfter/at internally).
      const rateLimits: RateLimitInfo[] = (deps.rateLimitStore?.list(site) ?? []).map(
        ({ site: s, model, message, unlockAt }) => ({ site: s, model, message, unlockAt }),
      )
      return toWireReading(reading, { site, sites: siteInfo(state, (s) => deps.store.refreshFailed(s)).sites }, rateLimits)
    },
    async config() {
      return { refreshMinutes: deps.refreshMinutes ?? 10 }
    },
    async setConfig(input) {
      const value = (input as { refreshMinutes?: unknown } | undefined)?.refreshMinutes
      // Re-check here as well: the host validates the schema, but a caller that
      // skips it must not reach a 0ms timer or a half-written range.
      const snapshot = deps.refreshMinutes ?? 10
      if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 30) {
        return { ok: false, refreshMinutes: snapshot, error: "refresh_minutes must be an integer from 1 to 30" }
      }
      const result = deps.setRefreshMinutes?.(value) ?? { ok: false, error: "settings editing is unavailable" }
      return {
        ok: result.ok,
        // On success the written value; on failure the last known one.
        refreshMinutes: result.ok ? value : snapshot,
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
    async listUnmapped(input) {
      const site = (input as { site?: Site } | undefined)?.site ?? "cn"
      const catalog = deps.getCatalog?.(site) ?? []
      const config = deps.loadConfig?.()
      if (!config) return { models: [] }
      return { models: unmappedModels(catalog, config) }
    },
    async listModelsDev() {
      const catalog = deps.readModelsDevCatalog?.() ?? null
      // The providers the user already maps to, so the picker never hides a
      // provider a custom mapping depends on.
      const usedProviders = [...new Set(
        Object.values(deps.loadConfig?.()?.models ?? {}).map((m) => m.provider).filter(Boolean),
      )].sort()
      const providers = Object.entries(catalog ?? {})
        .map(([id, entry]) => ({
          id,
          models: Object.entries(entry.models ?? {})
            .map(([modelId, model]) => ({ id: modelId, name: model.name ?? modelId }))
            .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
        }))
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      return { usedProviders, providers }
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
  }
}
