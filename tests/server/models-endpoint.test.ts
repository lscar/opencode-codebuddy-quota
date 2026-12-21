import { describe, expect, it } from "bun:test"
import { createAccountAwareModelsCache, createModelsCache, toModelsList } from "../../src/server/models-endpoint"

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

describe("createAccountAwareModelsCache", () => {
  it("refetches when the active account changes, even within the TTL", async () => {
    let account = "acct-a"
    const calls: string[] = []
    const cache = createAccountAwareModelsCache(
      async (_site, acct) => {
        calls.push(acct)
        return [{ id: `${acct}-model` }]
      },
      () => account,
    )
    expect((await cache.get("cn")).data[0].id).toBe("acct-a-model")
    expect((await cache.get("cn")).data[0].id).toBe("acct-a-model")
    expect(calls).toEqual(["acct-a"])
    account = "acct-b"
    expect((await cache.get("cn")).data[0].id).toBe("acct-b-model")
    expect(calls).toEqual(["acct-a", "acct-b"])
  })

  it("invalidate drops the cached list and never caches a late fetch from the old account", async () => {
    let account = "acct-a"
    let releaseOld!: () => void
    const calls: string[] = []
    const cache = createAccountAwareModelsCache(
      async (_site, acct) => {
        calls.push(acct)
        if (acct === "acct-a" && calls.length === 1) {
          await new Promise<void>((r) => { releaseOld = r })
        }
        return [{ id: `${acct}-model` }]
      },
      () => account,
    )
    const first = cache.get("cn") // acct-a, pending
    account = "acct-b"
    cache.invalidate("cn")
    const second = cache.get("cn") // acct-b, fresh
    releaseOld()
    expect((await first).data[0].id).toBe("acct-a-model") // caller keeps its own answer
    expect((await second).data[0].id).toBe("acct-b-model")
    // The late acct-a result must not have replaced acct-b's cache entry.
    expect((await cache.get("cn")).data[0].id).toBe("acct-b-model")
  })
})
