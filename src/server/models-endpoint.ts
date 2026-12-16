import type { Site } from "../shared"

/** OpenAI's `/models` wire shape. */
export interface ModelsListEntry {
  id: string
  object: "model"
  created: number
  owned_by: string
}

export interface ModelsListResponse {
  object: "list"
  data: ModelsListEntry[]
}

const OWNED_BY: Readonly<Record<Site, string>> = {
  cn: "codebuddy-cn",
  intl: "codebuddy-intl",
}

export function toModelsList(models: readonly { id: string }[], ownedBy: string): ModelsListResponse {
  return {
    object: "list",
    data: models.map((model) => ({
      id: model.id,
      object: "model",
      // The catalog has no creation timestamps; inventing one would make the
      // endpoint lie to clients that rely on this field, so use the epoch.
      created: 0,
      owned_by: ownedBy,
    })),
  }
}

const TTL_MS = 300_000

/**
 * Caches the already-shaped response per site. Refreshing `/v3/config` on every
 * list call would be wasteful and rate-limit the account; five minutes matches
 * how often the provider config is rewritten.
 *
 * The pending promise is what gets stored, replaced once it settles (the same
 * shape `token-store.ts`'s `ensureFresh` uses): N concurrent cold requests share
 * one `/v3/config` fetch, which a rate-limited upstream would otherwise answer
 * with errors. A rejection is never cached, so the next call retries.
 */
export function createModelsCache(
  fetchModels: (site: Site) => Promise<readonly { id: string }[]>,
  now: () => number = Date.now,
): { get(site: Site): Promise<ModelsListResponse> } {
  const entries = new Map<Site, { at: number; value: ModelsListResponse }>()
  const inFlight = new Map<Site, Promise<ModelsListResponse>>()
  return {
    get(site: Site): Promise<ModelsListResponse> {
      const cached = entries.get(site)
      if (cached && now() - cached.at < TTL_MS) return Promise.resolve(cached.value)
      const pending = inFlight.get(site)
      if (pending) return pending
      // Shape once and cache the finished body, not the raw ids, so a cache hit
      // does no mapping work at all.
      const task = fetchModels(site)
        .then((models) => {
          const value = toModelsList(models, OWNED_BY[site])
          entries.set(site, { at: now(), value })
          return value
        })
        .finally(() => {
          inFlight.delete(site)
        })
      inFlight.set(site, task)
      return task
    },
  }
}

/**
 * Wraps a models cache with an account-keyed invalidation hook: switching
 * accounts can change the entitled model list, but the plain cache is keyed
 * only by site and its pending promise would keep serving (or resolving later
 * with) the previous account's catalog. `invalidate` bumps an epoch per site so
 * an already-running fetch from the old account is neither reused nor cached.
 */
export function createAccountAwareModelsCache(
  fetchModels: (site: Site, accountId: string) => Promise<readonly { id: string }[]>,
  accountIdOf: (site: Site) => string | null,
  now: () => number = Date.now,
): { get(site: Site): Promise<ModelsListResponse>; invalidate(site: Site): void } {
  const entries = new Map<Site, { at: number; value: ModelsListResponse; account: string }>()
  const inFlight = new Map<string, Promise<ModelsListResponse>>()
  const epoch: Record<Site, number> = { cn: 0, intl: 0 }
  return {
    async get(site: Site): Promise<ModelsListResponse> {
      const account = accountIdOf(site) ?? ""
      const cached = entries.get(site)
      if (cached && cached.account === account && now() - cached.at < TTL_MS) return cached.value
      const key = `${site}:${account}`
      const pending = inFlight.get(key)
      if (pending) return pending
      const myEpoch = epoch[site]
      const task = (async () => {
        const models = await fetchModels(site, account)
        const value = toModelsList(models, OWNED_BY[site])
        // Never cache a catalog fetched for an account that is no longer active
        // or whose site was invalidated while the request was in flight.
        if (epoch[site] === myEpoch && (accountIdOf(site) ?? "") === account) {
          entries.set(site, { at: now(), value, account })
        }
        return value
      })().finally(() => {
        if (inFlight.get(key) === task) inFlight.delete(key)
      })
      inFlight.set(key, task)
      return task
    },
    invalidate(site: Site) {
      epoch[site] += 1
      entries.delete(site)
    },
  }
}
