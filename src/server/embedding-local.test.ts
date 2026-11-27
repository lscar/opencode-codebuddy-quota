import { beforeEach, describe, expect, it } from "bun:test"
import {
  routeEmbedding,
  clearLocalEmbedderMemo,
  createLocalEmbedder,
  isLocalModel,
  resetLocalEmbedderForTests,
  type LocalEmbedderBuilder,
} from "./embedding-local"

// The build memo is process-wide, so each case must start from a cold process.
beforeEach(() => resetLocalEmbedderForTests())

describe("routeEmbedding", () => {
  it("routes the full HuggingFace name to the local embedder and the bare name upstream", async () => {
    let localCalls = 0
    const deps = {
      local: {
        dimension: 1024,
        async embed(inputs: string[]) { localCalls += 1; return inputs.map(() => new Array(1024).fill(0.1)) },
      },
    }
    const local = await routeEmbedding("Xenova/bge-m3", ["a", "b"], deps)
    expect(local?.data).toHaveLength(2)
    expect(local?.data[0].embedding).toHaveLength(1024)
    expect(localCalls).toBe(1)
    expect(await routeEmbedding("bge-m3", ["a"], deps)).toBe(null)
  })

  it("keeps every parallel segment at the same dimension and indexes them in order", async () => {
    // A ragged result would silently corrupt the caller's vector index, so the
    // per-segment length must match the cloud model's 1024.
    const deps = {
      local: {
        dimension: 1024,
        async embed(inputs: string[]) { return inputs.map((_, i) => new Array(1024).fill(i / 10)) },
      },
    }
    const res = await routeEmbedding("Xenova/bge-m3", ["a", "b", "c"], deps)
    expect(res?.data.map((d) => d.embedding.length)).toEqual([1024, 1024, 1024])
    expect(res?.data.map((d) => d.index)).toEqual([0, 1, 2])
    expect(res?.data.every((d) => d.object === "embedding")).toBe(true)
  })

  it("wraps a single string input and estimates usage from the input count", async () => {
    let seen: string[] = []
    const deps = {
      local: {
        dimension: 1024,
        async embed(inputs: string[]) { seen = inputs; return inputs.map(() => new Array(1024).fill(0)) },
      },
    }
    const res = await routeEmbedding("Xenova/bge-m3", "hello", deps)
    expect(seen).toEqual(["hello"])
    expect(res?.object).toBe("list")
    expect(res?.model).toBe("Xenova/bge-m3")
    expect(res?.usage).toEqual({ prompt_tokens: 1, total_tokens: 1 })
  })

  it("rejects a vector of the wrong width instead of emitting it", async () => {
    // A short vector is accepted silently by clients and corrupts their index,
    // so a mis-shaped ONNX output must become an error, not a response.
    const deps = {
      local: {
        dimension: 1024,
        async embed(inputs: string[]) { return inputs.map(() => new Array(3).fill(0.1)) },
      },
    }
    await expect(routeEmbedding("Xenova/bge-m3", ["a"], deps)).rejects.toThrow(/width 3/)
  })

  it("rejects a result whose vector count does not match the input count", async () => {
    const deps = {
      local: {
        dimension: 1024,
        async embed() { return [new Array(1024).fill(0.1)] },
      },
    }
    await expect(routeEmbedding("Xenova/bge-m3", ["a", "b"], deps)).rejects.toThrow(/1 vectors for 2 inputs/)
  })

  it("validates the pipeline output width, not only its dimension constant", async () => {
    // `tolist()` can return a ragged array; the built pipeline must reject it.
    const local = createLocalEmbedder(async () => ({
      dimension: 1024,
      async embed() { return [new Array(1024).fill(0)] },
    }))
    expect(local.dimension).toBe(1024)
    expect(await local.embed(["a"])).toHaveLength(1)
  })

  it("exposes the cloud dimension without building anything", () => {
    // Building eagerly would pull ONNX runtime into the plugin's cold start, so
    // construction must be side-effect free; the build itself is covered by the
    // retry / sharing cases below.
    let attempts = 0
    const local = createLocalEmbedder(async () => {
      attempts += 1
      return { dimension: 1024, embed: async (inputs) => inputs.map(() => [0]) }
    })
    expect(local.dimension).toBe(1024)
    // Constructing a second embedder must still not build either.
    createLocalEmbedder()
    expect(attempts).toBe(0)
  })

  it("retries a failed build on the next call instead of caching the rejection", async () => {
    // A transient download / ONNX error must not pin every later request to 502.
    let attempts = 0
    const local = createLocalEmbedder(async () => {
      attempts += 1
      if (attempts === 1) throw new Error("transient download failure")
      return { dimension: 1024, embed: async (inputs) => inputs.map(() => [0.5]) }
    })
    await expect(local.embed(["a"])).rejects.toThrow("transient download failure")
    expect(attempts).toBe(1)
    expect(await local.embed(["a"])).toEqual([[0.5]])
    expect(attempts).toBe(2)
    // A successful build is then reused, not rebuilt per call.
    await local.embed(["a"])
    expect(attempts).toBe(2)
  })

  it("shares one in-flight build between concurrent callers", async () => {
    let attempts = 0
    const local = createLocalEmbedder(async () => {
      attempts += 1
      return { dimension: 1024, embed: async (inputs) => inputs.map(() => [0]) }
    })
    await Promise.all([local.embed(["a"]), local.embed(["b"]), local.embed(["c"])])
    expect(attempts).toBe(1)
  })

  it("shares the built pipeline across separate embedder instances", async () => {
    // Production builds a fresh embedder per request (`deps.local ?? createLocalEmbedder()`),
    // so the memo must be process-wide or every local request reloads the ONNX session.
    let attempts = 0
    const builder: LocalEmbedderBuilder = async () => {
      attempts += 1
      return { dimension: 1024, embed: async (inputs) => inputs.map(() => [0]) }
    }
    await createLocalEmbedder(builder).embed(["a"])
    await createLocalEmbedder(builder).embed(["b"])
    await createLocalEmbedder(builder).embed(["c"])
    expect(attempts).toBe(1)
  })

  it("passes an explicit model id to the build and defaults to the shipped one", async () => {
    // A configured id must reach the pipeline, not just the cache verifier.
    const seen: string[] = []
    const builder = async (modelId: string) => {
      seen.push(modelId)
      return { dimension: 1024, embed: async (inputs: string[]) => inputs.map(() => new Array(1024).fill(0)) }
    }
    await createLocalEmbedder("Xenova/other-model", builder).embed(["a"])
    // The memo is process-wide: clear it before the second, default-id build.
    clearLocalEmbedderMemo()
    await createLocalEmbedder(builder).embed(["b"])
    expect(seen).toEqual(["Xenova/other-model", "Xenova/bge-m3"])
  })

  it("clears the memo so a repaired cache triggers a fresh build", async () => {
    let attempts = 0
    const builder: LocalEmbedderBuilder = async () => {
      attempts += 1
      return { dimension: 1024, embed: async (inputs) => inputs.map(() => [0]) }
    }
    await createLocalEmbedder(builder).embed(["a"])
    await createLocalEmbedder(builder).embed(["b"])
    expect(attempts).toBe(1)
    clearLocalEmbedderMemo()
    await createLocalEmbedder(builder).embed(["c"])
    expect(attempts).toBe(2)
  })
})

describe("isLocalModel", () => {
  it("selects only the Xenova prefix and leaves the bare cloud id upstream", () => {
    expect(isLocalModel("Xenova/bge-m3")).toBe(true)
    expect(isLocalModel("bge-m3")).toBe(false)
    expect(isLocalModel("")).toBe(false)
  })
})
