import { describe, expect, it } from "bun:test"
import { DEFAULT_CONFIG, type QuotaConfig } from "./config"
import type { LocalEmbedding } from "./embedding-local"
import type { PrewarmDeps } from "./model-prewarm"
import { startPrewarm } from "../../server"

const config = (overrides: Partial<QuotaConfig>): QuotaConfig => ({ ...DEFAULT_CONFIG, ...overrides })

const localConfig = config({ embedding_model: "", local_embedding_model: "Xenova/bge-m3" })
const cloudConfig = config({ embedding_model: "bge-m3", local_embedding_model: "" })

const embedder = (onEmbed?: (inputs: string[]) => void): LocalEmbedding => ({
  dimension: 1024,
  embed: async (inputs) => {
    onEmbed?.(inputs)
    return []
  },
})

const noopLog = () => {}

describe("startPrewarm (startup wiring)", () => {
  it("cloud mode: never touches local-model code and returns cloud", () => {
    let warms = 0
    let builds = 0
    let clears = 0
    const mode = startPrewarm(cloudConfig, {
      warmLocalModel: async () => {
        warms++
        return embedder()
      },
      createLocalEmbedder: () => {
        builds++
        return embedder()
      },
      clearLocalEmbedderMemo: () => { clears++ },
      log: noopLog,
    })

    expect(mode).toBe("cloud")
    expect(warms).toBe(0)
    expect(builds).toBe(0)
    expect(clears).toBe(0)
  })

  it("local mode: warms once with the configured model id and returns local", async () => {
    const seen: PrewarmDeps[] = []
    const embeddedWith: string[][] = []
    const ids: (string | undefined)[] = []
    const mode = startPrewarm(localConfig, {
      warmLocalModel: async (deps) => {
        seen.push(deps)
        await deps.build()
        return embedder()
      },
      createLocalEmbedder: (modelId) => {
        ids.push(modelId)
        return embedder((inputs) => embeddedWith.push(inputs))
      },
      clearLocalEmbedderMemo: noopLog,
      log: noopLog,
    })

    expect(mode).toBe("local")
    expect(seen).toHaveLength(1)
    expect(seen[0].model).toBe("Xenova/bge-m3")
    // The builder must receive the configured id and trigger the real pipeline.
    expect(ids).toEqual(["Xenova/bge-m3"])
    expect(embeddedWith).toEqual([["ok"]])
  })

  it("swallows and logs a warmup rejection instead of throwing", async () => {
    const logs: string[] = []
    const boom = new Error("hub down")

    expect(() =>
      startPrewarm(localConfig, {
        warmLocalModel: async () => {
          throw boom
        },
        createLocalEmbedder: () => embedder(),
        clearLocalEmbedderMemo: noopLog,
        log: (m) => logs.push(m),
      }),
    ).not.toThrow()

    // The catch runs in a later microtask, as with the importModels() pattern.
    await Promise.resolve()
    expect(logs.join("\n")).toContain("hub down")
  })

  it("wires the memo reset to cache repair and rebuilds with the configured id", async () => {
    const configured = config({ embedding_model: "", local_embedding_model: "Xenova/other-model" })
    const ids: (string | undefined)[] = []
    let clears = 0
    let captured: PrewarmDeps | null = null

    startPrewarm(configured, {
      // Mimic warmLocalModel's delete -> reset -> rebuild retry.
      warmLocalModel: async (deps) => {
        captured = deps
        await deps.build()
        deps.onCacheRepair?.()
        await deps.build()
        return embedder()
      },
      createLocalEmbedder: (modelId) => {
        ids.push(modelId)
        return embedder()
      },
      clearLocalEmbedderMemo: () => { clears++ },
      log: noopLog,
    })

    await new Promise((r) => setTimeout(r, 0))
    // Assignments happen inside the fire-and-forget callback; TS cannot see them.
    expect((captured as PrewarmDeps | null)?.model).toBe("Xenova/other-model")
    expect(clears).toBe(1)
    // Both the cold build and the post-repair rebuild use the configured id.
    expect(ids).toEqual(["Xenova/other-model", "Xenova/other-model"])
  })
})
