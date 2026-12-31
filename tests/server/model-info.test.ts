import { describe, expect, it } from "bun:test"
import type { CatalogModel } from "../../src/server/catalog"
import { DEFAULT_CONFIG, type QuotaConfig } from "../../src/server/config"
import { buildModels, unmappedModels } from "../../src/server/model-info"
import type { ModelsDevCatalog } from "../../src/server/pricing"

const model = (id: string, name: string, credits: number | null): CatalogModel => ({
  id, name, credits, imageInput: true, efforts: ["high"], defaultEffort: "high",
})

const catalog = [
  model("hy4flash-free", "Hy4 flash", 0),
  model("hy4flash", "Hy4 flash", 0.03),
  model("hy4std", "Hy4", 0.29),
  model("glm-5.3-flash", "GLM-5.3-Flash", 0.08),
  model("space-bunny", "Space-Bunny", 0.08),
  model("hy3", "Hy3", 0),
]

/** Explicit fixture for mapping/exclusion semantics; shipped defaults are empty. */
const CONFIG: QuotaConfig = {
  ...DEFAULT_CONFIG,
  models: {
    "hy4flash-free": { provider: "tencent-tokenhub", model: "hy4-flash" },
    hy4flash: { provider: "tencent-tokenhub", model: "hy4-flash" },
    hy4std: { provider: "tencent-tokenhub", model: "hy4" },
    "glm-5.3-flash": { provider: "zhipuai", model: "glm-5.3-flash" },
    "deepseek-v4-pro": { provider: "deepseek", model: "deepseek-v4-pro" },
    "deepseek-v4.1-flash": { provider: "deepseek", model: "deepseek-v4-flash" },
    "step-5-preview": { provider: "stepfun", model: "step-5-preview" },
  },
  excluded_models: ["space-bunny", "hy3", "hy3-x", "auto", "max-model"],
}

const run = () => buildModels({ catalog, config: CONFIG, modelsDev: null, log: () => {} })

describe("buildModels", () => {
  it("drops excluded models entirely, even when unmapped", () => {
    const ids = run().map((m) => m.id)
    expect(ids).not.toContain("space-bunny")
    expect(ids).not.toContain("hy3")
  })

  it("offers a model that has no mapping, starred, and says why", () => {
    const logged: string[] = []
    const built = buildModels({
      catalog: [model("brand-new-model", "Brand New", 0.5), model("glm-5.3-flash", "GLM-5.3-Flash", 0.08)],
      config: CONFIG, modelsDev: null, log: (s) => logged.push(s),
    })
    expect(built.map((m) => m.id)).toEqual(["brand-new-model", "glm-5.3-flash"])
    const unmapped = built.find((m) => m.id === "brand-new-model")!
    expect(unmapped.name).toBe("Brand New*")
    // No models.dev entry means no trusted price; the gateway's own levels stand.
    expect(unmapped.cost).toEqual([])
    expect(unmapped.efforts).toEqual(["high"])
    expect(logged.join(" ")).toContain("brand-new-model")
  })

  it("still zero-prices an unmapped model the server marks free", () => {
    const built = buildModels({
      catalog: [model("brand-new-free", "Brand New Free", 0)],
      config: CONFIG,
      modelsDev: null,
      log: () => {},
    })
    expect(built[0].cost).toEqual([{ input: 0, output: 0, cache: { read: 0, write: 0 } }])
    expect(built[0].name).toBe("Brand New Free*")
  })

  it("puts the star after the credit suffix when unmapped names collide", () => {
    const built = buildModels({
      catalog: [model("new-a", "Twin", 0.1), model("new-b", "Twin", 0.2)],
      config: CONFIG,
      modelsDev: null,
      log: () => {},
    })
    expect(built.map((m) => m.name)).toEqual(["Twin(x0.10)*", "Twin(x0.20)*"])
  })

  it("does not mistake Object.prototype keys for mappings", () => {
    for (const id of ["constructor", "toString", "valueOf", "hasOwnProperty"]) {
      const built = buildModels({
        catalog: [model(id, id, 0.5)],
        config: CONFIG,
        modelsDev: null,
        log: () => {},
      })
      expect(built[0].name).toBe(`${id}*`)
      expect(built[0].cost).toEqual([])
    }
  })

  it("keeps the bare name when the remaining names do not collide", () => {
    const built = buildModels({
      catalog: [model("hy4flash-free", "Hy4 flash", 0), model("hy4std", "Hy4", 0.29)],
      config: CONFIG,
      modelsDev: null,
      log: () => {},
    })
    const names = Object.fromEntries(built.map((m) => [m.id, m.name]))
    expect(names["hy4flash-free"]).toBe("Hy4 flash")
    expect(names.hy4std).toBe("Hy4")
  })

  it("appends the credits factor only where names collide", () => {
    const names = Object.fromEntries(run().map((m) => [m.id, m.name]))
    expect(names["hy4flash-free"]).toBe("Hy4 flash(x0.00)")
    expect(names.hy4flash).toBe("Hy4 flash(x0.03)")
    expect(names.hy4std).toBe("Hy4")
    expect(names["glm-5.3-flash"]).toBe("GLM-5.3-Flash")
  })

  it("does not double-append the factor when catalog already labelled colliding names", () => {
    // catalog.ts labels names when promotions are present; if two such labelled
    // names still collide (same base + same credits), dedupeNames must not add a
    // second (xN) suffix.
    const catalogWithDupes: typeof catalog = [
      model("hy4std", "Twin(x0.29)", 0.29),
      model("hy4flash", "Twin(x0.29)", 0.29),
    ]
    const built = buildModels({ catalog: catalogWithDupes, config: CONFIG, modelsDev: null, log: () => {} })
    const names = built.map((m) => m.name)
    expect(names).toEqual(["Twin(x0.29)", "Twin(x0.29)"])
    expect(names.some((n) => n.includes(")("))).toBe(false)
  })

  it("offers both Hy4 flash ids, the free one priced at zero", () => {
    const built = run()
    expect(built.find((m) => m.id === "hy4flash-free")!.cost).toEqual([
      { input: 0, output: 0, cache: { read: 0, write: 0 } },
    ])
    // Without a models.dev entry the paid one cannot be priced and must stay
    // unpriced rather than inherit the free sibling's zero.
    expect(built.find((m) => m.id === "hy4flash")!.cost).toEqual([])
  })

  it("carries the resolved cost through to the assembled model", () => {
    const dev = {
      deepseek: {
        models: {
          "deepseek-v4-flash": {
            cost: { text: { input: { price: 0.15, cache: { read: 0.003 } }, output: { price: 0.6 } } },
          },
        },
      },
    } satisfies ModelsDevCatalog
    const c = catalog.concat([model("deepseek-v4.1-flash", "DeepSeek-V4.1-Flash", 0.11)])
    const built = buildModels({ catalog: c, config: CONFIG, modelsDev: dev, log: () => {} })
    const m = built.find((x) => x.id === "deepseek-v4.1-flash")!
    expect(m.cost).toEqual([{ input: 0.15, output: 0.6, cache: { read: 0.003, write: 0 } }])
  })

  it("gives a zero cost to a credits-0 model", () => {
    const built = buildModels({ catalog, config: CONFIG, modelsDev: null, log: () => {} })
    expect(built.find((x) => x.id === "hy4flash-free")!.cost).toEqual([
      { input: 0, output: 0, cache: { read: 0, write: 0 } },
    ])
  })

  it("does not mutate the input names", () => {
    run()
    expect(catalog.find((m) => m.id === "hy4std")!.name).toBe("Hy4")
  })

  it("gives every model the same fixed limit, whatever the catalog declared", () => {
    const m = run().find((x) => x.id === "glm-5.3-flash")!
    expect(m.limit).toEqual({ context: 500_000, output: 64_000 })
    expect(m.imageInput).toBe(true)
    // modelsDev is null here, so the server's levels stand.
    expect(m.efforts).toEqual(["high"])
    expect(m.defaultEffort).toBe("high")
  })

  it("derives every model's limit from the configured values in k", () => {
    const config: QuotaConfig = { ...DEFAULT_CONFIG, model_context_k: 300, model_output_k: 32 }
    const built = buildModels({ catalog, config, modelsDev: null, log: () => {} })
    expect(built.length).toBeGreaterThan(0)
    for (const m of built) expect(m.limit).toEqual({ context: 300_000, output: 32_000 })
  })

  it("keeps the default limits with DEFAULT_CONFIG", () => {
    const built = run()
    expect(built.length).toBeGreaterThan(0)
    for (const m of built) expect(m.limit).toEqual({ context: 500_000, output: 64_000 })
  })

  it("falls back to the default limits when a hand-edited config object lacks the fields", () => {
    const { model_context_k: _unusedContext, model_output_k: _unusedOutput, ...legacy } = DEFAULT_CONFIG
    expect(_unusedContext).toBe(500)
    expect(_unusedOutput).toBe(64)
    const built = buildModels({
      catalog,
      config: legacy as QuotaConfig,
      modelsDev: null,
      log: () => {},
    })
    expect(built.length).toBeGreaterThan(0)
    for (const m of built) expect(m.limit).toEqual({ context: 500_000, output: 64_000 })
  })

  it("falls back to the default limits when config fields are invalid", () => {
    const invalid: QuotaConfig[] = [
      { ...DEFAULT_CONFIG, model_context_k: 0, model_output_k: 64 },
      { ...DEFAULT_CONFIG, model_context_k: 300.5, model_output_k: 32 },
      { ...DEFAULT_CONFIG, model_context_k: 20_001, model_output_k: 64 },
      { ...DEFAULT_CONFIG, model_context_k: 100, model_output_k: 200 },
      { ...DEFAULT_CONFIG, model_context_k: Number.NaN, model_output_k: 64 },
    ]
    for (const config of invalid) {
      const built = buildModels({ catalog, config, modelsDev: null, log: () => {} })
      for (const m of built) expect(m.limit).toEqual({ context: 500_000, output: 64_000 })
    }
  })

  it("prefers the vendor's reasoning levels over the gateway's", () => {
    const dev = {
      deepseek: {
        models: {
          "deepseek-v4-pro": { capabilities: { reasoning: { supported: true, toggle: true, effort: ["low", "high", "max"] } } },
        },
      },
    } satisfies ModelsDevCatalog
    const server = { ...model("deepseek-v4-pro", "DeepSeek-V4-Pro", 0.51), efforts: ["high"], defaultEffort: "high" }
    const built = buildModels({
      catalog: [server],
      config: CONFIG,
      modelsDev: dev,
      log: () => {},
    })
    expect(built[0].efforts).toEqual(["low", "high", "max"])
  })

  it("falls back to the heaviest vendor level when the gateway default is not among them", () => {
    // Deliberately not sorted: `high` is the heaviest level but not the last one,
    // so this distinguishes "heaviest" from "last in the table".
    const dev = {
      stepfun: {
        models: {
          "step-5-preview": { capabilities: { reasoning: { effort: ["high", "low", "medium"] } } },
        },
      },
    } satisfies ModelsDevCatalog
    const server = { ...model("step-5-preview", "Step-5-Preview", 0.33), efforts: ["low", "medium", "high"], defaultEffort: "max" }
    const built = buildModels({ catalog: [server], config: CONFIG, modelsDev: dev, log: () => {} })
    // Last in the vendor table, but not the heaviest: only a real rank lookup finds it.
    expect(built[0].defaultEffort).toBe("medium")
  })

  it("keeps the server's levels for a model models.dev has no reasoning data for", () => {
    const dev = { xiaomi: { models: { "mimo-v2.6-pro": {} } } } satisfies ModelsDevCatalog
    const server = model("mimo-v2.6-pro", "Xiaomi MiMo", 0.13)
    const built = buildModels({ catalog: [server], config: CONFIG, modelsDev: dev, log: () => {} })
    expect(built[0].efforts).toEqual(["high"])
  })

  it("sorts the result by model id", () => {
    const ids = run().map((m) => m.id)
    expect(ids).toEqual([...ids].sort())
  })
})

describe("unmappedModels", () => {
  it("returns only the ids with no mapping, using the catalog's own name", () => {
    const c = [model("glm-5.3-flash", "GLM-5.3-Flash", 0.08), model("brand-new", "Brand New", 0)]
    const out = unmappedModels(c, CONFIG)
    expect(out).toEqual([{ id: "brand-new", name: "Brand New" }])
  })

  it("does not mistake Object.prototype keys for mappings", () => {
    const c = [model("constructor", "Ctor", 0)]
    expect(unmappedModels(c, CONFIG)).toEqual([{ id: "constructor", name: "Ctor" }])
  })

  it("returns an empty list when every model is mapped", () => {
    const c = [model("glm-5.3-flash", "GLM-5.3-Flash", 0.08)]
    expect(unmappedModels(c, CONFIG)).toEqual([])
  })

  it("drops excluded models even when they have no mapping", () => {
    // hy3 and space-bunny are in CONFIG.excluded_models.
    const c = [model("hy3", "Hy3", 0), model("space-bunny", "Space-Bunny", 0.08), model("brand-new", "Brand New", 0)]
    expect(unmappedModels(c, CONFIG)).toEqual([{ id: "brand-new", name: "Brand New" }])
  })
})
