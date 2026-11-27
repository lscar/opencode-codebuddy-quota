import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  fetchOfficialHashes,
  FLAGS_VERSION,
  readReadyFlag,
  sha256Of,
  verifyCache,
  writeReadyFlag,
  type ReadyFlag,
} from "./model-cache"

let cacheDir: string

beforeEach(() => {
  cacheDir = mkdtempSync(join(tmpdir(), "model-cache-"))
})

afterEach(() => {
  rmSync(cacheDir, { recursive: true, force: true })
})

const sampleFlag = (overrides: Partial<ReadyFlag> = {}): ReadyFlag => ({
  version: FLAGS_VERSION,
  model: "Xenova/bge-m3",
  revision: "commit-1",
  hashes: { "onnx/model_quantized.onnx": "hash-1", "tokenizer.json": "hash-2" },
  ...overrides,
})

describe("ready flag", () => {
  it("returns null when no flag file exists", () => {
    expect(readReadyFlag({ cacheDir })).toBeNull()
  })

  it("returns null when the flag file is corrupt JSON", () => {
    writeFileSync(join(cacheDir, "ready.json"), "{ not json")
    expect(readReadyFlag({ cacheDir })).toBeNull()
  })

  it("returns null when the flag version does not match", () => {
    writeFileSync(join(cacheDir, "ready.json"), JSON.stringify(sampleFlag({ version: FLAGS_VERSION + 1 })))
    expect(readReadyFlag({ cacheDir })).toBeNull()
  })

  it("returns null when the flag file has the wrong shape", () => {
    writeFileSync(join(cacheDir, "ready.json"), JSON.stringify({ version: FLAGS_VERSION, model: 42 }))
    expect(readReadyFlag({ cacheDir })).toBeNull()
  })

  it("round-trips a valid flag through ready.json without leaving a temp file", () => {
    const flag = sampleFlag()
    writeReadyFlag(flag, { cacheDir })

    expect(JSON.parse(readFileSync(join(cacheDir, "ready.json"), "utf8"))).toEqual(flag)
    expect(readReadyFlag({ cacheDir })).toEqual(flag)
    expect(readdirSync(cacheDir)).toEqual(["ready.json"])
  })

  it("creates the cache directory when writing a flag into a fresh path", () => {
    const nested = join(cacheDir, "fresh", "nested")
    writeReadyFlag(sampleFlag(), { cacheDir: nested })
    expect(readReadyFlag({ cacheDir: nested })).not.toBeNull()
  })
})

describe("sha256Of", () => {
  it("uses the standard sha256 digest for blob contents", () => {
    expect(sha256Of("hello")).toBe("2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824")
  })
})

describe("fetchOfficialHashes", () => {
  it("reads the Hub blobs API and keeps only siblings with an LFS sha256", async () => {
    const urls: string[] = []
    const fetchImpl = (async (input: string | URL | Request) => {
      urls.push(String(input))
      return new Response(
        JSON.stringify({
          sha: "commit-1",
          siblings: [
            { rfilename: "config.json" },
            { rfilename: "onnx/model_quantized.onnx", lfs: { sha256: "hash-1" } },
            { rfilename: "tokenizer.json", lfs: { sha256: "hash-2" } },
            { rfilename: "no-sha.bin", lfs: { oid: "git-oid" } },
          ],
        }),
        { status: 200 },
      )
    }) as unknown as typeof fetch

    expect(await fetchOfficialHashes("Xenova/bge-m3", { fetchImpl })).toEqual({
      revision: "commit-1",
      hashes: { "onnx/model_quantized.onnx": "hash-1", "tokenizer.json": "hash-2" },
    })
    expect(urls).toEqual(["https://huggingface.co/api/models/Xenova/bge-m3?blobs=true"])
  })

  it("propagates HTTP failures so the caller can retry", async () => {
    const fetchImpl = (async () =>
      new Response("not found", { status: 404 })) as unknown as typeof fetch
    await expect(fetchOfficialHashes("Xenova/bge-m3", { fetchImpl })).rejects.toThrow()
  })
})

describe("verifyCache", () => {
  const model = "Xenova/bge-m3"
  // transformers.js FS cache: path.join(env.cacheDir, pathJoin(modelId, filename))
  const modelDir = (dir: string) => join(dir, "Xenova", "bge-m3")
  // Only LFS files carry an official sha256; small files have no lfs.sha256.
  const official = { "onnx/model_quantized.onnx": "hash-1", "tokenizer.json": "hash-2" }
  const nonLfsFiles = ["config.json", "tokenizer_config.json", "special_tokens_map.json", "README.md"]
  const hashByPath = (path: string) =>
    path.endsWith("model_quantized.onnx") ? "hash-1" : path.endsWith("tokenizer.json") ? "hash-2" : "unchecked"

  it("accepts a cache where every official file has the expected hash", () => {
    const seenDirs: string[] = []
    const seenPaths: string[] = []
    const result = verifyCache({
      cacheDir,
      model,
      official,
      listFiles: (dir) => {
        seenDirs.push(dir)
        return ["onnx/model_quantized.onnx", "tokenizer.json"]
      },
      hashFile: (path) => {
        seenPaths.push(path)
        return hashByPath(path)
      },
    })

    expect(result).toEqual({ ok: true, badFiles: [] })
    expect(seenDirs).toEqual([modelDir(cacheDir)])
    expect(seenPaths).toEqual([
      join(modelDir(cacheDir), "onnx", "model_quantized.onnx"),
      join(modelDir(cacheDir), "tokenizer.json"),
    ])
  })

  it("ignores local files that have no official LFS hash", () => {
    const seenPaths: string[] = []
    const result = verifyCache({
      cacheDir,
      model,
      official,
      listFiles: () => [...nonLfsFiles, "onnx/model_quantized.onnx", "tokenizer.json"],
      hashFile: (path) => {
        seenPaths.push(path)
        return hashByPath(path)
      },
    })

    expect(result).toEqual({ ok: true, badFiles: [] })
    expect(seenPaths).toEqual([
      join(modelDir(cacheDir), "onnx", "model_quantized.onnx"),
      join(modelDir(cacheDir), "tokenizer.json"),
    ])
  })

  it("reports a file whose contents do not match its official hash", () => {
    const result = verifyCache({
      cacheDir,
      model,
      official,
      listFiles: () => ["onnx/model_quantized.onnx", "tokenizer.json"],
      hashFile: (path) => (path.endsWith("model_quantized.onnx") ? "wrong-hash" : "hash-2"),
    })

    expect(result.ok).toBe(false)
    expect(result.badFiles).toEqual([join(modelDir(cacheDir), "onnx", "model_quantized.onnx")])
  })

  it("reports an official file that is missing locally", () => {
    const result = verifyCache({
      cacheDir,
      model,
      official,
      listFiles: () => ["tokenizer.json"],
      hashFile: hashByPath,
    })

    expect(result.ok).toBe(false)
    expect(result.badFiles).toEqual([join(modelDir(cacheDir), "onnx", "model_quantized.onnx")])
  })

  it("fails verification without throwing when the model directory cannot be listed", () => {
    const result = verifyCache({
      cacheDir,
      model,
      official,
      listFiles: () => {
        throw new Error("no such directory")
      },
      hashFile: hashByPath,
    })

    expect(result).toEqual({ ok: false, badFiles: [] })
  })

  it("fails verification without throwing when an official file cannot be hashed", () => {
    const result = verifyCache({
      cacheDir,
      model,
      official,
      listFiles: () => ["onnx/model_quantized.onnx", "tokenizer.json"],
      hashFile: (path) => {
        if (path.endsWith("model_quantized.onnx")) throw new Error("unreadable")
        return "hash-2"
      },
    })

    expect(result.ok).toBe(false)
    expect(result.badFiles).toEqual([join(modelDir(cacheDir), "onnx", "model_quantized.onnx")])
  })
})
