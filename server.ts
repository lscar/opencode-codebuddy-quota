import { existsSync, writeFileSync } from "node:fs"
import { Plugin } from "@opencode/plugin"
import { CodebuddyQuota } from "./rpc"
import { PROXY_PORT, type Site } from "./src/shared"
import { fetchCatalog, type CatalogModel } from "./src/server/catalog"
import { ensureConfigFile, loadConfig, opencodeConfigPath, setModelExcluded, setModelMapping, setSettings, type QuotaConfig } from "./src/server/config"
import { writeProvider } from "./src/server/config-writer"
import { setupGateway } from "./src/server/gateway-setup"
import { ensureGateway, releaseGateway } from "./src/server/gateway-owner"
import { registerThenGateway } from "./src/server/setup-order"
import type { SiteAuth } from "./src/server/login"
import { createDedupedLogger } from "./src/server/logger"
import { buildModels } from "./src/server/model-info"
import { createAccountAwareModelsCache, type ModelsListResponse } from "./src/server/models-endpoint"
import { readCatalog, readModelsDevCatalog } from "./src/server/models-dev"
import type { ModelsDevCatalog } from "./src/server/pricing"
import { latestTaggedVersion } from "./src/server/package-version"
import { createProxy } from "./src/server/proxy"
import { createQuotaSource } from "./src/server/quota-source"
import { createCheckinSource } from "./src/server/checkin-source"
import { claimCheckin, fetchCheckinStatus } from "./src/server/checkin"
import { claimAllAccounts, type AccountRef } from "./src/server/checkin-all"
import { isChecked, localDate, markChecked, readRecord } from "./src/server/checkin-record"
import { scheduleStartupCheckin } from "./src/server/startup-checkin"
import { createTravelSource } from "./src/server/travel-source"
import { createTravelWiring, type TravelWiring } from "./src/server/travel-wiring"
import { claimTravel, departTravel, getBuddyInfo, getTravelStatus } from "./src/server/travel"
import { isClaimedToday, markClaimed, markTravelled, markTraveling, readTravelRecord } from "./src/server/travel-record"
import { createRateLimitStore } from "./src/server/rate-limit-store"
import { makeRpcHandlers } from "./src/server/rpc-handlers"
import { anySignal, timeoutSignal } from "./src/server/signal"
import { sharedTokenStore } from "./src/server/token-store"
import { fetchUpstream } from "./src/server/upstream"

const UPSTREAM_TIMEOUT_MS = 15_000

/** Offline inputs the /v2/models list is built from; injected so the seam is testable. */
export interface ModelsSourceDeps {
  loadConfig: () => QuotaConfig
  readModelsDevCatalog: () => ModelsDevCatalog | null
  getAuth: (site: Site) => SiteAuth | null
  fetchCatalog: typeof fetchCatalog
  buildModels: typeof buildModels
  log: (message: string) => void
}

/**
 * Build the per-site model source for GET /v2/models. Only offline inputs are
 * resolved: a registry/version lookup would add latency and an npm dependency
 * to a request that only needs the mapped model ids (provider writes still do
 * the version lookup through `importDeps`).
 */
interface ModelsSourceHolder {
  get(site: Site): Promise<ModelsListResponse>
  invalidate(site: Site): void
  /** Rebind to the calling setup's deps; the cache itself stays process-wide. */
  rebind(deps: ModelsSourceDeps): void
  /** Build id so a holder from an older code version is never reused. */
  __version: string
}

// Bump whenever the holder's shape changes: a hot reload keeps globalThis but
// re-runs this module, so stale holders must be discarded rather than trusted.
const MODELS_SOURCE_VERSION = "v2-rebind"

/**
 * Process-wide model source. The gateway is bound once per process and reused
 * across plugin reloads, so its `/models` provider would otherwise keep the
 * first setup's cache while a later setup's deps differ. The source and its
 * cache stay shared, but `rebind` updates the deps (getAuth/fetchCatalog/etc.)
 * to the calling setup on every `createModelsSource` call, so a reload uses
 * fresh closures without throwing away the shared cache.
 */
export function createModelsSource(
  deps: ModelsSourceDeps,
): { get(site: Site): Promise<ModelsListResponse>; invalidate(site: Site): void } {
  const holder = globalThis as unknown as { __codebuddyQuotaModelsSource?: ModelsSourceHolder }
  const existing = holder.__codebuddyQuotaModelsSource
  // A hot reload can leave an object created by a previous code version on
  // globalThis. It may lack `rebind` (older build) or carry stale closures.
  // Only reuse a holder from *this* code version; otherwise rebuild cleanly.
  if (existing && typeof existing.rebind === "function" && existing.__version === MODELS_SOURCE_VERSION) {
    existing.rebind(deps)
    return existing
  }
  // Mutable reference: cache callbacks always call the latest bound deps.
  let current = deps
  const cache = createAccountAwareModelsCache(
    async (site) => {
      const auth = current.getAuth(site)
      if (!auth) throw new Error(`no account for ${site}`)
      const catalog = await current.fetchCatalog({ site, auth })
      return current.buildModels({
        catalog,
        config: current.loadConfig(),
        modelsDev: current.readModelsDevCatalog(),
        log: current.log,
      })
    },
    (site) => current.getAuth(site)?.id ?? null,
  )
  const source: ModelsSourceHolder = {
    get: (site: Site) => cache.get(site),
    invalidate: (site: Site) => cache.invalidate(site),
    rebind: (next: ModelsSourceDeps) => { current = next },
    __version: MODELS_SOURCE_VERSION,
  }
  holder.__codebuddyQuotaModelsSource = source
  return source
}

export default Plugin.define({
  id: "codebuddy-quota",
  async setup(ctx) {
    const log = createDedupedLogger((line) => console.warn(line), "[codebuddy-quota]")

    // Make the editable config discoverable before anything reads it. The file
    // sits in OpenCode's own config directory; an existing one is left alone.
    try {
      const configFile = ensureConfigFile()
      if (configFile.created) log(`created ${configFile.path}; edit it to add or override model mappings`)
      else if (configFile.upgraded) {
        log(`rewrote ${configFile.path} to the shipped defaults; the previous copy is ${configFile.path}.bak`)
      }
    } catch (error) {
      log(`could not create the model config: ${String((error as Error)?.message ?? error)}`)
    }

    // Restore both sites' credentials from the plugin-owned cache; no CLI auth
    // file is read, and no token ever reaches the GUI.
    const store = sharedTokenStore()
    // One shared store: the proxy records 429s and the read handler exposes them.
    const rateLimitStore = createRateLimitStore()

    const source = createQuotaSource({
      readForSite: (site, signal, accountId) => {
        const timeout = timeoutSignal(UPSTREAM_TIMEOUT_MS)
        return store
          .ensureFresh(site, accountId)
          .then((auth) =>
            fetchUpstream({ auth, signal: signal ? anySignal([signal, timeout]) : timeout }),
          )
      },
    })

    const checkinSource = createCheckinSource({
      authForSite: (site, accountId) => store.ensureFresh(site, accountId),
      onChecked: (_site, accountId) => {
        markChecked(accountId, localDate(Date.now()))
      },
    })

    // Declared before travelSource so its callbacks can delegate to the wiring
    // once the startup pass is created below.
    let travelWiring: TravelWiring | undefined
    const travelSource = createTravelSource({
      authForSite: (site, accountId) => store.ensureFresh(site, accountId),
      fetchStatus: async (auth, signal) => {
        // A hung upstream travel GET must not stall the whole read RPC (single-flight
        // would otherwise pin every later read to the same never-settling promise).
        const timeout = timeoutSignal(UPSTREAM_TIMEOUT_MS)
        const combined = signal ? anySignal([signal, timeout]) : timeout
        const [buddy, status] = await Promise.all([
          getBuddyInfo({ auth, signal: combined }),
          getTravelStatus({ auth, signal: combined }),
        ])
        return { buddy, status }
      },
      departTravel: (auth, locationId) => departTravel({ auth, locationId }),
      claimTravel: (auth, recordId) => claimTravel({ auth, recordId }),
      isClaimedToday: (accountId, date) => isClaimedToday(readTravelRecord(), accountId, date),
      markTravelled: (accountId, date) => { markTravelled(accountId, date) },
      markClaimed: (accountId, date, info) => { markClaimed(accountId, date, info) },
      onArriving: (event) => { travelWiring?.onArriving(event) },
      onChange: (accountId) => { travelWiring?.cancel(accountId) },
    })

    /**
     * Model import: for every site that has an account, fetch its cli-whitelist
     * catalog with that site's JWT and write a dedicated provider block. The
     * legacy `codebuddy` provider is never touched.
     */
    /** Shared inputs for a model import, resolved once per import pass. */
    const importDeps = async () => {
      const config = loadConfig()
      const modelsDev = readModelsDevCatalog()
      const latest = await latestTaggedVersion()
      return {
        target: opencodeConfigPath(),
        config,
        modelsDev,
        packageVersion: latest ?? config.package_version,
      }
    }

    // GET /v2/models is generated locally from the same mapped catalog the
    // provider import uses, so the advertised ids match what OpenCode can call.
    // The raw catalog per site is kept alongside so the settings page can list
    // unmapped models without another network round trip. The source and the
    // catalog map are process-wide because the gateway survives reloads and its
    // /models provider must see an account switch made by any later instance.
    const sharedCatalogs = globalThis as unknown as {
      __codebuddyQuotaCatalogs?: Map<Site, readonly CatalogModel[]>
    }
    if (!sharedCatalogs.__codebuddyQuotaCatalogs) sharedCatalogs.__codebuddyQuotaCatalogs = new Map()
    const catalogBySite = sharedCatalogs.__codebuddyQuotaCatalogs
    const models = createModelsSource({
      loadConfig,
      readModelsDevCatalog,
      getAuth: (site) => store.get(site),
      fetchCatalog: async (args) => {
        const catalog = await fetchCatalog(args)
        catalogBySite.set(args.site, catalog)
        return catalog
      },
      buildModels,
      log,
    })
    // Invalidate the account-keyed model cache and the settings-page catalog
    // snapshot whenever the active account can change: models are entitled per
    // account and the cached catalog would otherwise belong to the old one.
    const invalidateModels = (site: Site) => {
      models.invalidate(site)
      catalogBySite.delete(site)
    }

    /** Import one site's models; reused after login so a new account lands in config. */
    const importSite = async (
      site: Site,
      deps: Awaited<ReturnType<typeof importDeps>>,
    ) => {
      const auth = store.get(site)
      if (!auth) {
        log(`no ${site} account; skipping its model import`)
        return
      }
      try {
        const catalog = await fetchCatalog({ site, auth })
        catalogBySite.set(site, catalog)
        const models = buildModels({ catalog, config: deps.config, modelsDev: deps.modelsDev, log })
        if (models.length === 0) {
          log(`${site} catalog produced no models; skipping write`)
          return
        }
        const result = writeProvider({
          jsoncPath: deps.target,
          providerId: site === "cn" ? "codebuddy-cn" : "codebuddy-intl",
          models,
          packageVersion: deps.packageVersion,
          proxyPort: PROXY_PORT,
          backup: (path, content) => {
            const backupPath = `${path}.codebuddy-quota.bak`
            try {
              // Only the first backup is kept, so the pre-plugin original survives.
              if (!existsSync(backupPath)) writeFileSync(backupPath, content, "utf8")
            } catch {
              // Backup is best-effort; never block the provider write.
            }
          },
        })
        if (result.status === "skipped") log(`${site} provider write skipped: ${result.reason}`)
        else if (result.status === "written") log(`${site} provider written`)
      } catch (error) {
        log(`${site} model import failed: ${String((error as Error)?.message ?? error)}`)
      }
    }

    const importModels = async () => {
      const deps = await importDeps()
      for (const site of ["cn", "intl"] as Site[]) await importSite(site, deps)
    }
    // Fire-and-forget: keep a future init failure from becoming an unhandled
    // rejection (importSite already catches its own site-level errors).
    void importModels().catch((error) =>
      log(`model import failed: ${String((error as Error)?.message ?? error)}`),
    )

    const handlers = makeRpcHandlers({
      store,
      source,
      log,
      rateLimitStore,
      setSettings: (refreshMinutes, overwriteConfig, autoActivities, contextK, outputK) =>
        setSettings({}, refreshMinutes, overwriteConfig, autoActivities, contextK, outputK),
      setModelMapping: (id, mapping) => setModelMapping({}, id, mapping),
      setModelExcluded: (id, excluded) => setModelExcluded({}, id, excluded),
      getCatalog: (site) => catalogBySite.get(site) ?? null,
      readModelsDevCatalog,
      readCatalogStatus: () => readCatalog(),
      loadConfig,
      afterLogin: async (site) => importSite(site, await importDeps()),
      // A limits save rewrote the config, so re-import to apply it immediately.
      afterSettingsChange: () => importModels(),
      onAccountChange: invalidateModels,
      checkin: checkinSource,
      checkinRecord: () => ({
        isChecked: (accountId, date) => isChecked(readRecord(), accountId, date),
      }),
      travel: travelSource,
      travelRecord: () => ({
        isClaimedToday: (accountId, date) => isClaimedToday(readTravelRecord(), accountId, date),
      }),
    })

    const collectAccounts = (): AccountRef[] => {
      const cache = store.all()
      const all: AccountRef[] = []
      for (const site of ["cn", "intl"] as Site[])
        for (const auth of cache.accounts[site]) all.push({ site, auth })
      return all
    }

    // One delayed check per startup: five minutes in, claim the daily check-in
    // for every account that has an open activity (not just the active one).
    const startupCheckin = scheduleStartupCheckin({
      enabled: () => loadConfig().auto_activities,
      check: () => claimAllAccounts({
        accounts: collectAccounts,
        fresh: (site, accountId) => store.ensureFresh(site, accountId),
        status: (auth) => fetchCheckinStatus({ auth }),
        claim: (auth) => claimCheckin({ auth }),
        isChecked: (accountId, date) => isChecked(readRecord(), accountId, date),
        mark: markChecked,
        now: Date.now,
        log,
      }),
    })
    // Parallel travel pass on the same startup boundary. runTravelAll itself
    // skips intl and enterprise accounts, so the full account list is safe here.
    travelWiring = createTravelWiring({
      accounts: collectAccounts,
      fresh: (site, accountId) => store.ensureFresh(site, accountId),
      log,
      onChange: () => {},
      // Read/write through the live travel section so a claimed trip skips all
      // travel API calls for the rest of the local day.
      isClaimedToday: (accountId, date) => isClaimedToday(readTravelRecord(), accountId, date),
      markClaimed: (accountId, date, info) => { markClaimed(accountId, date, info) },
      markTraveling: (accountId, date, info) => { markTraveling(accountId, date, info) },
    })
    const startupTravel = scheduleStartupCheckin({
      enabled: () => loadConfig().auto_activities,
      check: () => travelWiring.run(),
    })
    // Local reverse proxy: providers point here; the proxy injects the current
    // site's JWT on each request. The first plugin instance binds the port; a
    // reload reuses the process-wide server, so there is no dispose/setup
    // listen gap. Port conflicts are logged by the owner and stay non-fatal.
    const { registration, gw } = await registerThenGateway({
      register: () => ctx.rpc.register(CodebuddyQuota, handlers),
      setupGateway: (deps) =>
        setupGateway({
          ensureGateway,
          releaseGateway,
          createServer: () =>
            createProxy({
              store, log, models: (site) => models.get(site), rateLimitStore,
            }),
          ...deps,
          log,
        }),
    })

    return () => {
      startupCheckin.cancel()
      startupTravel.cancel()
      travelWiring.cancel()
      void registration.dispose()
      // Only drop our reference; the owner closes the shared server after the
      // last holder is gone and its grace window has elapsed.
      void gw.dispose()
    }
  },
})
