import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { FLAGS_VERSION, readReadyFlag, sha256Of, writeReadyFlag, type ReadyFlag } from "./model-cache"
import { type LocalEmbedding } from "./embedding-local"
import { warmLocalModel, type PrewarmDeps } from "./model-prewarm"

const MODEL = "Xenova/bge-m3"
const OTHER_MODEL = "Xenova/other-model"
const OFFICIAL = { "config.json": "hash-1", "onnx/model_quantized.onnx": "hash-2" }

let cacheDir: string
let logs: string[]

beforeEach(() => {
  cacheDir = mkdtempSync(join(tmpdir(), "model-prewarm-"))
  logs = []
})

afterEach(() => {
  rmSync(cacheDir, { recursive: true, force: true })
})

const embedder = (): LocalEmbedding => ({ dimension: 1024, embed: async () => [] })

/** A Hub response carrying the two official LFS files with their sha256. */
const hashesFetch = (sha = "commit-1"): typeof fetch =>
  (async () =>
    new Response(
      JSON.stringify({
        sha,
        siblings: [
          { rfilename: "config.json", lfs: { sha256: OFFICIAL["config.json"] } },
          { rfilename: "onnx/model_quantized.onnx", lfs: { sha256: OFFICIAL["onnx/model_quantized.onnx"] } },
        ],
      }),
      { status: 200 },
    )) as unknown as typeof fetch

const throwIfCalled = (what: string): never => {
  throw new Error(`${what} should not have been called`)
}

const okSeam = () => ({
  listFiles: (_dir: string) => Object.keys(OFFICIAL),
  hashFile: (path: string) => (path.endsWith("config.json") ? OFFICIAL["config.json"] : OFFICIAL["onnx/model_quantized.onnx"]),
})

const depsFor = (overrides: Partial<PrewarmDeps> = {}): PrewarmDeps => ({
  model: MODEL,
  build: async () => embedder(),
  fetchImpl: hashesFetch(),
  cacheDir,
  log: (s) => logs.push(s),
  ...okSeam(),
  ...overrides,
})

const sampleFlag = (overrides: Partial<ReadyFlag> = {}): ReadyFlag => ({
  version: FLAGS_VERSION,
  model: MODEL,
  revision: "commit-1",
  hashes: OFFICIAL,
  ...overrides,
})

describe("warmLocalModel", () => {
  it("trusts a valid ready flag: builds once, never fetches or verifies", async () => {
    writeReadyFlag(sampleFlag(), { cacheDir })
    let builds = 0
    const result = await warmLocalModel(
      depsFor({
        build: async () => {
          builds++
          return embedder()
        },
        fetchImpl: (async () => throwIfCalled("fetch")) as unknown as typeof fetch,
        listFiles: () => throwIfCalled("listFiles"),
        hashFile: () => throwIfCalled("hashFile"),
      }),
    )

    expect(builds).toBe(1)
    expect(result.dimension).toBe(1024)
  })

  it("ignores a ready flag for a different model and rewarms the configured model", async () => {
    // A still-valid flag from the previously configured model must not skip the
    // Hub verification for the new model id.
    writeReadyFlag(sampleFlag(), { cacheDir })
    let fetches = 0
    let builds = 0
    let lists = 0
    let hashes = 0
    const upstream = hashesFetch("commit-2")
    const fetchImpl = (async (input: string | URL | Request) => {
      fetches++
      return upstream(input)
    }) as unknown as typeof fetch

    const result = await warmLocalModel(
      depsFor({
        model: OTHER_MODEL,
        build: async () => {
          builds++
          return embedder()
        },
        fetchImpl,
        listFiles: (_dir) => {
          lists++
          return Object.keys(OFFICIAL)
        },
        hashFile: (path) => {
          hashes++
          return path.endsWith("config.json") ? OFFICIAL["config.json"] : OFFICIAL["onnx/model_quantized.onnx"]
        },
      }),
    )

    expect(result.dimension).toBe(1024)
    expect(fetches).toBe(1)
    expect(builds).toBe(1)
    expect(lists).toBe(1)
    expect(hashes).toBe(2)
    expect(readReadyFlag({ cacheDir })).toEqual(sampleFlag({ model: OTHER_MODEL, revision: "commit-2" }))
  })

  it("fetches hashes, builds once and writes the flag when verification passes", async () => {
    let builds = 0
    const result = await warmLocalModel(
      depsFor({
        build: async () => {
          builds++
          return embedder()
        },
      }),
    )

    expect(builds).toBe(1)
    expect(result.dimension).toBe(1024)
    expect(readReadyFlag({ cacheDir })).toEqual(sampleFlag())
  })

  it("deletes bad files, rebuilds and writes the flag when the retry verifies", async () => {
    const modelDir = join(cacheDir, MODEL)
    const configPath = join(modelDir, "config.json")
    const onnxPath = join(modelDir, "onnx", "model_quantized.onnx")
    mkdirSync(join(modelDir, "onnx"), { recursive: true })
    writeFileSync(configPath, "corrupt")
    writeFileSync(onnxPath, "good")

    let builds = 0
    let verifies = 0
    const result = await warmLocalModel(
      depsFor({
        build: async () => {
          builds++
          return embedder()
        },
        listFiles: () => Object.keys(OFFICIAL),
        hashFile: (path) => {
          verifies++
          if (path.endsWith("config.json")) return verifies === 1 ? "WRONG" : OFFICIAL["config.json"]
          return OFFICIAL["onnx/model_quantized.onnx"]
        },
      }),
    )

    expect(builds).toBe(2)
    expect(result.dimension).toBe(1024)
    expect(readFileSync(onnxPath, "utf8")).toBe("good")
    expect(() => readFileSync(configPath)).toThrow()
    expect(readReadyFlag({ cacheDir })).toEqual(sampleFlag())
  })

  it("does not write the flag when verification still fails after the retry", async () => {
    let builds = 0
    const result = await warmLocalModel(
      depsFor({
        build: async () => {
          builds++
          return embedder()
        },
        listFiles: () => Object.keys(OFFICIAL),
        hashFile: (path) => (path.endsWith("config.json") ? "WRONG" : OFFICIAL["onnx/model_quantized.onnx"]),
      }),
    )

    expect(builds).toBe(2)
    expect(result.dimension).toBe(1024)
    expect(readReadyFlag({ cacheDir })).toBeNull()
    expect(logs.join("\n")).toContain("verification")
  })

  it("clears the builder memo only on the delete-and-rebuild retry", async () => {
    let repairs = 0
    let verifies = 0
    const result = await warmLocalModel(
      depsFor({
        listFiles: () => Object.keys(OFFICIAL),
        hashFile: (path) => {
          verifies++
          if (path.endsWith("config.json") && verifies === 1) return "WRONG"
          return path.endsWith("config.json")
            ? OFFICIAL["config.json"]
            : OFFICIAL["onnx/model_quantized.onnx"]
        },
        onCacheRepair: () => {
          repairs++
        },
      }),
    )

    expect(result.dimension).toBe(1024)
    expect(repairs).toBe(1)
    expect(readReadyFlag({ cacheDir })).toEqual(sampleFlag())
  })

  it("does not clear the builder memo when no repair is needed", async () => {
    let repairs = 0
    await warmLocalModel(depsFor({ onCacheRepair: () => { repairs++ } }))
    expect(repairs).toBe(0)
  })

  it("logs and rejects without writing the flag when the hash fetch throws", async () => {
    const boom = new Error("hub down")
    await expect(
      warmLocalModel(
        depsFor({
          fetchImpl: (async () => {
            throw boom
          }) as unknown as typeof fetch,
        }),
      ),
    ).rejects.toBe(boom)

    expect(readReadyFlag({ cacheDir })).toBeNull()
    expect(logs.join("\n")).toContain("prewarm failed")
  })

  it("shares one build across concurrent warmups through a memoised build", async () => {
    let realBuilds = 0
    let memo: Promise<LocalEmbedding> | null = null
    const shared = embedder()
    const build = () => {
      if (!memo) {
        realBuilds++
        memo = Promise.resolve(shared)
      }
      return memo
    }
    const deps = depsFor({ build })

    const [first, second] = await Promise.all([warmLocalModel(deps), warmLocalModel(deps)])

    expect(realBuilds).toBe(1)
    expect(first).toBe(shared)
    expect(second).toBe(shared)
  })

  it("default seams verify nested files recursively without treating directories as bad files", async () => {
    const configHash = sha256Of("config")
    const onnxHash = sha256Of("onnx")
    const modelDir = join(cacheDir, MODEL)
    mkdirSync(join(modelDir, "onnx"), { recursive: true })
    writeFileSync(join(modelDir, "config.json"), "config")
    writeFileSync(join(modelDir, "onnx", "model_quantized.onnx"), "onnx")

    const fetchImpl = (async () =>
      new Response(
        JSON.stringify({
          sha: "commit-1",
          siblings: [
            { rfilename: "config.json", lfs: { sha256: configHash } },
            { rfilename: "onnx/model_quantized.onnx", lfs: { sha256: onnxHash } },
          ],
        }),
        { status: 200 },
      )) as unknown as typeof fetch

    // No listFiles/hashFile injected: exercise the real recursive/file-hash seams.
    await warmLocalModel({
      model: MODEL,
      build: async () => embedder(),
      fetchImpl,
      cacheDir,
      log: (s) => logs.push(s),
    })

    expect(readReadyFlag({ cacheDir })).toEqual(
      sampleFlag({ hashes: { "config.json": configHash, "onnx/model_quantized.onnx": onnxHash } }),
    )
    expect(logs.join("\n")).not.toContain("verification failed")
  })
})
