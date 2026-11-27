import type { QuotaConfig } from "./config"

/**
 * Choose the embedding backend from configuration alone. Pure: no I/O and no
 * request-body sniffing, so proxy routing and startup warmup agree on one rule.
 * Local mode requires an explicit opt-in: the cloud model must be disabled
 * *and* a local model must be named.
 */
export function resolveEmbeddingMode(
  config: Pick<QuotaConfig, "embedding_model" | "local_embedding_model">,
): "cloud" | "local" {
  if (config.local_embedding_model !== "" && config.embedding_model === "") return "local"
  return "cloud"
}
