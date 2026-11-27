import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { DEFAULT_PACKAGE_VERSION, isVersion } from "./package-spec"

/** Where a CodeBuddy model lives in the models.dev catalog. */
export interface ModelMapping {
  /** models.dev provider id, e.g. `deepseek`, `zhipuai`, `tencent-tokenhub`. */
  provider: string
  /** The id the provider files the model under, which is not always CodeBuddy's. */
  model: string
}

/** Keys the user may override; everything else in the file is ignored. */
export interface QuotaConfig {
  /** CodeBuddy model id → its models.dev entry. A model absent here is never offered. */
  models: Record<string, ModelMapping>
  /** Hard block, applied on top of `models`: listed ids are dropped even when mapped. */
  excluded_models: string[]
  /**
   * The `@ai-sdk/openai-compatible` version to write when the npm lookup fails
   * or is unavailable. Ships as "the version this plugin was tested against", so
   * an offline start still produces a working config rather than a bare spec
   * OpenCode would resolve unpredictably.
   */
  package_version: string
  /** Cloud embedding model id; set to `""` to disable cloud embeddings. */
  embedding_model: string
  /** Local (transformers.js) embedding model id; `""` means no local model. */
  local_embedding_model: string
}

/**
 * Mirrors `config.default.json`. The JSON file is documentation plus the
 * schema anchor; the constant is what runs, so nothing has to read a file at
 * plugin load time. A test asserts the two never drift apart.
 */
export const DEFAULT_CONFIG: QuotaConfig = {
  models: {
    "deepseek-v4-pro": { provider: "deepseek", model: "deepseek-v4-pro" },
    // CodeBuddy's revision of v4.1-flash is the vendor's plain v4-flash.
    "deepseek-v4.1-flash": { provider: "deepseek", model: "deepseek-v4-flash" },
    "glm-5.3-flash": { provider: "zhipuai", model: "glm-5.3-flash" },
    "glm-5.3-flashx": { provider: "zhipuai", model: "glm-5.3-flashx" },
    "minimax-m3.1-flash": { provider: "minimax-cn", model: "MiniMax-M3.1-Flash" },
    "step-5-preview": { provider: "stepfun", model: "step-5-preview" },
    "mimo-v2.6-pro": { provider: "xiaomi", model: "mimo-v2.6-pro" },
    hy4std: { provider: "tencent-tokenhub", model: "hy4" },
    // `Hy4 flash` ships twice: a free id and a paid one. models.dev has no
    // flash entry, so both map to Hy4; the free one is zero-priced by credits.
    "hy4flash-free": { provider: "tencent-tokenhub", model: "hy4" },
    hy4flash: { provider: "tencent-tokenhub", model: "hy4" },
    hy4free: { provider: "tencent-tokenhub", model: "hy4" },
    hy3: { provider: "tencent-tokenhub", model: "hy3" },
    "hy3-x": { provider: "tencent-tokenhub", model: "hy3" },
    // Same model as minimax-m3.1-flash; CodeBuddy just bills it under its own id.
    "space-bunny": { provider: "minimax-cn", model: "MiniMax-M3.1-Flash" },
    // International-site cli-whitelist (ids from /v3/config agents[cli]).
    // Four virtual routing aliases (default/fast/balanced/primary-model) have no
    // models.dev entity and are intentionally left unmapped so they are skipped.
    "hy4-preview": { provider: "tencent-tokenhub", model: "hy4-preview" },
    // SG variant shares the same underlying model; models.dev has no separate id.
    "deepseek-v4.1-flash-sg": { provider: "deepseek", model: "deepseek-v4-flash" },
    // models.dev v3 carries all GPT ids under openai; use the official vendor.
    "gpt-6-astra": { provider: "openai", model: "gpt-6-astra" },
    "gpt-6.1-sol": { provider: "openai", model: "gpt-6.1-sol" },
    "gpt-6-sol": { provider: "openai", model: "gpt-6-sol" },
    "gpt-6-luna": { provider: "openai", model: "gpt-6-luna" },
    "gpt-5.6-sol": { provider: "openai", model: "gpt-5.6-sol" },
    "gpt-5.6-terra": { provider: "openai", model: "gpt-5.6-terra" },
    "gpt-5.5": { provider: "openai", model: "gpt-5.5" },
    "gpt-5.4": { provider: "openai", model: "gpt-5.4" },
    "gpt-5.6-luna": { provider: "openai", model: "gpt-5.6-luna" },
    // Official vendor mappings: reseller entries carry distorted prices.
    "grok-4.7": { provider: "xai", model: "grok-4.7" },
    "gemini-3.8-flash": { provider: "google", model: "gemini-3.8-flash" },
    "glm-5.3": { provider: "zhipuai", model: "glm-5.3" },
    // models.dev's `zhipuai` provider has no glm-5.4 entry; only coding-plan
    // resellers do. tencent-token-plan is the one carrying real per-token prices.
    "glm-5.4": { provider: "tencent-token-plan", model: "glm-5.4" },
    "glm-5.2": { provider: "zhipuai", model: "glm-5.2" },
    // moonshotai is the official vendor; wafer.ai resells kimi at skewed prices.
    "kimi-k3.1-pro": { provider: "moonshotai", model: "kimi-k3.1-pro" },
    "kimi-k3": { provider: "moonshotai", model: "kimi-k3" },
    "kimi-k3.1-pro-highspeed": { provider: "moonshotai", model: "kimi-k3.1-pro-highspeed" },
  },
  // auto/max-model are virtual routing tiers with no models.dev entity; exclude
  // them explicitly rather than relying on the no-mapping skip.
  excluded_models: ["space-bunny", "hy3", "hy3-x", "auto", "max-model"],
  package_version: DEFAULT_PACKAGE_VERSION,
  embedding_model: "bge-m3",
  local_embedding_model: "",
}

export const CONFIG_FILE_NAME = "codebuddy-quota.json"

/** `$XDG_CONFIG_HOME/opencode`, or `~/.config/opencode` when it is unset. */
export function configDir(
  env: Record<string, string | undefined> = process.env,
  home: string = homedir(),
): string {
  const xdg = env.XDG_CONFIG_HOME
  if (xdg) return join(xdg, "opencode")
  return join(home, ".config", "opencode")
}

/** `~/.config/opencode/codebuddy-quota.json`, beside the user's `opencode.json(c)`. */
export function configPath(home: string = homedir()): string {
  return join(configDir(undefined, home), CONFIG_FILE_NAME)
}

/**
 * The names OpenCode accepts for a config file, in the order it prefers them.
 * Both parse; JSONC is the one with comments.
 */
export const OPENCODE_CONFIG_NAMES = ["opencode.jsonc", "opencode.json"] as const

/**
 * The OpenCode config this plugin should edit.
 *
 * OpenCode reads `opencode.jsonc` or `opencode.json`, whichever exists — a user
 * who picked `.json` must not be left with a plugin that silently imports
 * nothing. The first name that exists wins; with neither present the returned
 * path ends in `.jsonc`, matching what OpenCode writes for a fresh config.
 */
export function opencodeConfigPath(
  dir: string = configDir(),
  exists: (path: string) => boolean = existsSync,
): string {
  for (const name of OPENCODE_CONFIG_NAMES) {
    const candidate = join(dir, name)
    if (exists(candidate)) return candidate
  }
  return join(dir, OPENCODE_CONFIG_NAMES[0])
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * `{ codebuddyId: { provider, model } }`. A single malformed entry drops the
 * whole field rather than half-applying it — a partially understood model list
 * is worse than the shipped one.
 */
function modelMap(value: unknown): Record<string, ModelMapping> | undefined {
  if (!isRecord(value)) return undefined
  const out: Record<string, ModelMapping> = {}
  for (const [id, entry] of Object.entries(value)) {
    if (id.length === 0 || !isRecord(entry)) return undefined
    const { provider, model } = entry as Record<string, unknown>
    if (typeof provider !== "string" || provider.length === 0) return undefined
    if (typeof model !== "string" || model.length === 0) return undefined
    out[id] = { provider, model }
  }
  return out
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: string[] = []
  for (const v of value) {
    if (typeof v !== "string" || v.length === 0) return undefined
    out.push(v)
  }
  return out
}

/**
 * Unlike `stringList`, an empty string is a meaningful value here: it is how a
 * user disables one embedding backend. Only the wrong type falls back.
 */
function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

export interface LoadConfigDeps {
  configPath?: string
  readFile?: (path: string) => string
}

/**
 * The user file is layered over the defaults: `models` merges one level deep so
 * a user who adds a model does not have to repeat the twelve shipped ones, while
 * `excluded_models` replaces wholesale. A field that fails validation silently
 * keeps its default so one typo cannot take the rest down. This function never
 * throws — a broken config must not stop the quota panel.
 */
export function loadConfig(deps: LoadConfigDeps = {}): QuotaConfig {
  const path = deps.configPath ?? configPath()
  const read = deps.readFile ?? ((p: string) => readFileSync(p, "utf8"))

  let parsed: unknown
  try {
    parsed = JSON.parse(read(path))
  } catch {
    return DEFAULT_CONFIG
  }
  if (!isRecord(parsed)) return DEFAULT_CONFIG

  const models = modelMap(parsed.models)
  const excluded = stringList(parsed.excluded_models)
  // Only a real version may reach the config writer: anything else would be
  // written verbatim into the provider's `package` spec.
  const packageVersion = isVersion(parsed.package_version) ? parsed.package_version : undefined

  return {
    models: models ? { ...DEFAULT_CONFIG.models, ...models } : DEFAULT_CONFIG.models,
    excluded_models: excluded ?? DEFAULT_CONFIG.excluded_models,
    package_version: packageVersion ?? DEFAULT_CONFIG.package_version,
    embedding_model: optionalString(parsed.embedding_model) ?? DEFAULT_CONFIG.embedding_model,
    local_embedding_model:
      optionalString(parsed.local_embedding_model) ?? DEFAULT_CONFIG.local_embedding_model,
  }
}
