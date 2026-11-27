import { join } from "node:path"
import { configDir } from "./config"

/** An in-process embedder that mirrors the cloud `bge-m3` contract. */
export interface LocalEmbedding {
  embed(inputs: string[]): Promise<number[][]>
  readonly dimension: number
}

/** OpenAI's `/embeddings` wire shape. */
export interface EmbeddingResponse {
  object: "list"
  data: { object: "embedding"; index: number; embedding: number[] }[]
  model: string
  usage: { prompt_tokens: number; total_tokens: number }
}

/** The cloud model is 1024-dim; a local result must not change the caller's index shape. */
const DIMENSION = 1024

/**
 * Guard the wire shape against a mis-shaped ONNX output. A vector of the wrong
 * width would be accepted by clients with no error and silently corrupt their
 * index, so it is converted into a failure here, at the one place every local
 * result passes through.
 */
function assertVectors(vectors: number[][], expected: number, count: number): number[][] {
  if (vectors.length !== count) {
    throw new Error(`local embedder returned ${vectors.length} vectors for ${count} inputs`)
  }
  for (const vector of vectors) {
    if (!Array.isArray(vector) || vector.length !== expected) {
      throw new Error(`local embedder returned a vector of width ${vector?.length} (expected ${expected})`)
    }
  }
  return vectors
}

/**
 * The full HuggingFace id is the only local selector. The bare `bge-m3` must keep
 * going upstream so existing cloud callers are unaffected.
 */
const LOCAL_PREFIX = "Xenova/"

/**
 * Single source of truth for the local-vs-upstream split; `proxy.ts` uses this
 * too, so the two call sites cannot drift apart.
 */
export function isLocalModel(model: string): boolean {
  return model.startsWith(LOCAL_PREFIX)
}

/** Keep the cache inside the plugin's own config tree so it never fights OpenCode or opencode-mem. */
export const MODEL_CACHE_DIR = join(configDir(), "codebuddy-quota-models")

export async function routeEmbedding(
  model: string,
  input: string | string[],
  deps: { local: LocalEmbedding },
): Promise<EmbeddingResponse | null> {
  if (!isLocalModel(model)) return null
  const inputs = Array.isArray(input) ? input : [input]
  const vectors = assertVectors(await deps.local.embed(inputs), DIMENSION, inputs.length)
  return {
    object: "list",
    data: vectors.map((embedding, index) => ({ object: "embedding" as const, index, embedding })),
    model,
    // Tokenisation would need the model's own tokenizer; a per-input count is
    // enough to keep the field populated without pulling one in.
    usage: { prompt_tokens: inputs.length, total_tokens: inputs.length },
  }
}

/** The slice of transformers.js this module uses. */
type FeatureExtractor = (
  inputs: string[],
  options: { pooling: "cls"; normalize: boolean },
) => Promise<{ tolist(): number[][] }>

/** The shipped default; a configured local model id overrides it. */
const DEFAULT_LOCAL_MODEL = "Xenova/bge-m3"

/**
 * A build is expensive (~600 MB download + ONNX load), so failures must not be
 * sticky. The builder receives the target id so tests can assert which model a
 * factory was asked to load without downloading it.
 */
export type LocalEmbedderBuilder = (modelId: string) => Promise<LocalEmbedding>

/**
 * The successful pipeline is memoised at module scope on purpose: production
 * constructs a new embedder per request (`deps.local ?? createLocalEmbedder()`),
 * so a per-instance memo would reload the ONNX sessions on every local call.
 */
let pending: Promise<LocalEmbedding> | null = null

/**
 * Forget the memoised build. Production calls this after repairing a corrupt
 * cache: the files that were deleted must be downloaded again, and the memo
 * would otherwise hand every later request the old, broken pipeline. Only the
 * repair path calls it; one pipeline per process is still the normal contract.
 */
export function clearLocalEmbedderMemo(): void {
  pending = null
}

/** Test alias: each case must start from a cold process. */
export function resetLocalEmbedderForTests(): void {
  clearLocalEmbedderMemo()
}

/**
 * Builds the pipeline on first use. `@huggingface/transformers` is imported
 * dynamically on purpose: a static import would make every plugin cold start
 * pay for ONNX runtime even though almost no request uses local embeddings.
 * The promise is memoised process-wide so concurrent first requests share one
 * pipeline. A failed build clears the memo before rethrowing, otherwise a single
 * transient download error would pin every later request to 502 until the
 * process restarts.
 *
 * Both call styles are supported: `createLocalEmbedder(modelId, builder)` and
 * the legacy `createLocalEmbedder(builder)`, so existing callers keep the
 * shipped default id. `builder` exists so tests can exercise the retry without
 * downloading the model.
 */
export function createLocalEmbedder(modelId?: string, builder?: LocalEmbedderBuilder): LocalEmbedding
export function createLocalEmbedder(builder: LocalEmbedderBuilder, modelId?: string): LocalEmbedding
export function createLocalEmbedder(
  first?: string | LocalEmbedderBuilder,
  second?: string | LocalEmbedderBuilder,
): LocalEmbedding {
  const modelId = typeof first === "string" ? first : typeof second === "string" ? second : DEFAULT_LOCAL_MODEL
  const builder = typeof first === "function" ? first : typeof second === "function" ? second : undefined
  const build = async (): Promise<LocalEmbedding> => {
    const { pipeline, env } = await import("@huggingface/transformers")
    // Must be set before the pipeline is created, otherwise the model lands in
    // the shared default cache.
    env.cacheDir = MODEL_CACHE_DIR
    // The configured id drives both the download and the cache directory that
    // prewarm verifies (model-cache.ts uses `join(cacheDir, model)`).
    const extractor = (await pipeline("feature-extraction", modelId, { dtype: "q8" })) as FeatureExtractor
    return {
      dimension: DIMENSION,
      embed: async (inputs) => {
        const output = await extractor(inputs, { pooling: "cls", normalize: true })
        // Validate the raw ONNX rows, not just the wire response: `tolist()` can
        // hand back a ragged array that would otherwise only fail much later.
        return assertVectors(output.tolist(), DIMENSION, inputs.length)
      },
    }
  }
  const ensure = (): Promise<LocalEmbedding> => {
    if (!pending) {
      pending = (builder ? builder(modelId) : build()).catch((error: unknown) => {
        // Rejections are not nullish, so `??=` would reuse them forever.
        pending = null
        throw error
      })
    }
    return pending
  }
  return {
    dimension: DIMENSION,
    embed: async (inputs) => (await ensure()).embed(inputs),
  }
}
