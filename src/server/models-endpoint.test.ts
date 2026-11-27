import { describe, expect, it } from "bun:test"
import { createModelsCache, toModelsList } from "./models-endpoint"

describe("toModelsList", () => {
  it("shapes OpenAI's model list", () => {
    expect(toModelsList([{ id: "hy4std" }, { id: "glm-5.4" }], "codebuddy-cn")).toEqual({
      object: "list",
      data: [
        { id: "hy4std", object: "model", created: 0, owned_by: "codebuddy-cn" },
        { id: "glm-5.4", object: "model", created: 0, owned_by: "codebuddy-cn" },
      ],
    })
  })
})

describe("createModelsCache", () => {
  it("caches per site for five minutes", async () => {
    let clock = 0
    let cnCalls = 0
    const cache = createModelsCache(async (site) => {
      if (site === "cn") cnCalls += 1
      return [{ id: `${site}-model` }]
    }, () => clock)
    await cache.get("cn")
    await cache.get("cn")
    expect(cnCalls).toBe(1)
    expect((await cache.get("cn")).data[0].owned_by).toBe("codebuddy-cn")
    clock = 300_001
    await cache.get("cn")
    expect(cnCalls).toBe(2)
  })

  it("does not serve one site's list for the other", async () => {
    const cache = createModelsCache(async (site) => [{ id: `${site}-model` }])
    expect((await cache.get("cn")).data[0].id).toBe("cn-model")
    expect((await cache.get("intl")).data[0].id).toBe("intl-model")
  })

  it("collapses concurrent cold requests into one fetch", async () => {
    let calls = 0
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    const cache = createModelsCache(async (site) => {
      calls += 1
      await gate
      return [{ id: `${site}-model` }]
    })
    const a = cache.get("cn")
    const b = cache.get("cn")
    const c = cache.get("cn")
    expect(calls).toBe(1)
    release?.()
    const results = await Promise.all([a, b, c])
    expect(results.map((r) => r.data[0].id)).toEqual(["cn-model", "cn-model", "cn-model"])
    expect(calls).toBe(1)
    // Settled and cached: a later call is a hit, not a fourth fetch.
    await cache.get("cn")
    expect(calls).toBe(1)
  })

  it("does not cache a rejected fetch", async () => {
    let calls = 0
    const cache = createModelsCache(async () => {
      calls += 1
      if (calls === 1) throw new Error("catalog HTTP 500")
      return [{ id: "cn-model" }]
    })
    await expect(cache.get("cn")).rejects.toThrow("catalog HTTP 500")
    expect((await cache.get("cn")).data[0].id).toBe("cn-model")
    expect(calls).toBe(2)
  })
})
