import { describe, expect, it } from "bun:test"
import { createModelsSource } from "../server"
import { DEFAULT_CONFIG } from "../src/server/config"
import type { SiteAuth } from "../src/server/login"
import type { CatalogModel } from "../src/server/catalog"
import type { ImportedModel } from "../src/server/model-info"
import type { Site } from "../src/shared"

const auth = (site: Site): SiteAuth => ({
  id: `${site}:u1`, accessToken: "a", refreshToken: "r",
  expiresAt: Date.now() + 3_600_000, refreshExpiresAt: Date.now() + 86_400_000,
  uid: "u1", enterpriseId: null,
  realmDomain: site === "cn" ? "www.codebuddy.cn" : "www.codebuddy.ai",
  endpoint: site === "cn" ? "https://copilot.tencent.com" : "https://www.codebuddy.ai",
  usageHost: site === "cn" ? "www.codebuddy.cn" : "www.codebuddy.ai",
})

const catalog: readonly CatalogModel[] = [{ id: "hy4std", name: "Hy4", credits: null, imageInput: false, efforts: [], defaultEffort: null }]
const imported: readonly ImportedModel[] = [{
  id: "hy4std", name: "Hy4",
  cost: [{ input: 1, output: 1, cache: { read: 0, write: 0 } }],
  limit: { context: 500_000, output: 64_000 },
  imageInput: false, efforts: [], defaultEffort: null,
}]

describe("createModelsSource", () => {
  // The source is process-wide so the gateway's /models provider and every
  // later setup observe the same invalidation; reset it between tests.
  const resetModelsSource = () => {
    delete (globalThis as unknown as { __codebuddyQuotaModelsSource?: unknown }).__codebuddyQuotaModelsSource
  }

  it("rebuilds cleanly when globalThis holds a stale holder from an older code version", async () => {
    // Hot reload keeps globalThis but re-runs the module. An older build stored
    // a holder with only get/invalidate (no rebind/version). Reading it must not
    // throw `existing.rebind is not a function` and must yield a working source.
    ;(globalThis as unknown as { __codebuddyQuotaModelsSource?: unknown }).__codebuddyQuotaModelsSource = {
      get: () => Promise.reject(new Error("stale")),
      invalidate: () => {},
    }
    const models = createModelsSource({
      loadConfig: () => DEFAULT_CONFIG,
      readModelsDevCatalog: () => null,
      getAuth: (site) => auth(site),
      fetchCatalog: (async () => catalog) as typeof import("../src/server/catalog").fetchCatalog,
      buildModels: (() => imported) as typeof import("../src/server/model-info").buildModels,
      log: () => {},
    })
    expect((await models.get("cn")).data[0].id).toBe("hy4std")
  })
  it("never runs the npm-registry version lookup", async () => {
    // The source intentionally resolves offline inputs only (`server.ts`'s
    // import path still calls `latestTaggedVersion`). `latestTaggedVersion`
    // swallows its own errors and its result is discarded, so asserting on the
    // returned list proves nothing: probe the registry itself instead and fail
    // if the request is ever made. `registry.npmjs.org` has no Bun-served
    // package, and `fetch` is spied on for a case a resolver bypasses it.
    const hostsSeen: string[] = []
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async (input: string | URL | Request) => {
      hostsSeen.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
      throw new Error("network is unavailable in this test")
    }) as unknown as typeof fetch
    resetModelsSource()
    try {
      const models = createModelsSource({
        loadConfig: () => DEFAULT_CONFIG,
        readModelsDevCatalog: () => null,
        getAuth: (site) => auth(site),
        fetchCatalog: (async () => catalog) as typeof import("../src/server/catalog").fetchCatalog,
        buildModels: (() => imported) as typeof import("../src/server/model-info").buildModels,
        log: () => {},
      })
      const list = await models.get("cn")
      expect(list).toEqual({
        object: "list",
        data: [{ id: "hy4std", object: "model", created: 0, owned_by: "codebuddy-cn" }],
      })
    } finally {
      globalThis.fetch = originalFetch
    }
    expect(hostsSeen).toEqual([])
  })

  it("does not resolve config or models-dev until a request is actually made", async () => {
    let configReads = 0
    let devReads = 0
    resetModelsSource()
    const models = createModelsSource({
      loadConfig: () => { configReads += 1; return DEFAULT_CONFIG },
      readModelsDevCatalog: () => { devReads += 1; return null },
      getAuth: (site) => auth(site),
      fetchCatalog: (async () => catalog) as typeof import("../src/server/catalog").fetchCatalog,
      buildModels: (() => imported) as typeof import("../src/server/model-info").buildModels,
      log: () => {},
    })
    expect(configReads).toBe(0)
    expect(devReads).toBe(0)
    await models.get("cn")
    expect(configReads).toBe(1)
    expect(devReads).toBe(1)
  })
})
