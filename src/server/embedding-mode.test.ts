import { describe, expect, it } from "bun:test"
import type { QuotaConfig } from "./config"
import { resolveEmbeddingMode } from "./embedding-mode"

type EmbeddingKeys = Pick<QuotaConfig, "embedding_model" | "local_embedding_model">

const mode = (embedding_model: string, local_embedding_model: string) =>
  resolveEmbeddingMode({ embedding_model, local_embedding_model } satisfies EmbeddingKeys)

describe("resolveEmbeddingMode", () => {
  it("stays on cloud when both a cloud and a local model are configured", () => {
    expect(mode("bge-m3", "Xenova/bge-m3")).toBe("cloud")
  })

  it("goes local only when cloud is disabled and a local model is set", () => {
    expect(mode("", "Xenova/bge-m3")).toBe("local")
  })

  it("stays on cloud when neither model is configured", () => {
    expect(mode("", "")).toBe("cloud")
  })

  it("stays on cloud when only a cloud model is configured", () => {
    expect(mode("bge-m3", "")).toBe("cloud")
  })
})
