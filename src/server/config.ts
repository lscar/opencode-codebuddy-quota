import { randomBytes } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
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
  /**
   * CodeBuddy model id → its models.dev entry. A model absent here is still
   * offered, with `*` appended to its display name, but carries no trusted
   * price (unless upstream marks it free) and no vendor reasoning levels.
   */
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
  /**
   * Opt-in to receiving new shipped defaults. When true and the file's
   * `plugin_version` is behind this plugin's version, the whole file is
   * rewritten from the defaults (the previous copy is kept as `.bak`). Off by
   * default: user edits win over later plugin updates.
   */
  overwrite_config: boolean
  /**
   * Minutes between background quota refreshes. Shorter keeps the capsule
   * fresher but polls more; bounded to a sane 1..30 range.
   */
  refresh_minutes: number
  /**
   * Run the daily activities (check-in and the cat travel depart/claim flow)
   * once, five minutes after startup. On by default: the startup run is the
   * only way a desktop user ever completes them without opening the CodeBuddy
   * client. `auto_checkin` in older config files is still read as a fallback.
   */
  auto_activities: boolean
  /**
   * Global model context/output limits in thousands of tokens (k). Stored in k so
   * the settings page can show compact numbers; buildModels multiplies by 1000
   * on import, so a change takes effect on the next startup / model import.
   */
  model_context_k: number
  model_output_k: number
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
    // CodeBuddy replaced its preview with the final Step-5 id on the cli allowlist.
    "step-5": { provider: "stepfun", model: "step-5" },
    "mimo-v2.6-pro": { provider: "xiaomi", model: "mimo-v2.6-pro" },
    hy4std: { provider: "tencent-tokenhub", model: "hy4" },
    // `Hy4 flash` ships twice: a free id and a paid one. Both map to models.dev's
    // hy4-flash; the free one is zero-priced by credits.
    "hy4flash-free": { provider: "tencent-tokenhub", model: "hy4-flash" },
    hy4flash: { provider: "tencent-tokenhub", model: "hy4-flash" },
    hy4free: { provider: "tencent-tokenhub", model: "hy4" },
    hy3: { provider: "tencent-tokenhub", model: "hy3" },
    "hy3-x": { provider: "tencent-tokenhub", model: "hy3" },
    // Same model as minimax-m3.1-flash; CodeBuddy just bills it under its own id.
    "space-bunny": { provider: "minimax-cn", model: "MiniMax-M3.1-Flash" },
    // International-site cli-whitelist (ids from /v3/config agents[cli]).
    // The four virtual routing aliases (default/fast/balanced/primary-model)
    // have no models.dev entity. Not mapped: they are shown with a `*` unless
    // excluded by the user. The current catalog uses auto/max-model instead.
    "hy4-preview": { provider: "tencent-tokenhub", model: "hy4-preview" },
    // SG variant shares the same underlying model; models.dev has no separate id.
    "deepseek-v4.1-flash-sg": { provider: "deepseek", model: "deepseek-v4-flash" },
    // models.dev carries all GPT ids under openai; use the official vendor.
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
    "glm-5.4": { provider: "zhipuai", model: "glm-5.4" },
    "glm-5.2": { provider: "zhipuai", model: "glm-5.2" },
    // moonshotai is the official vendor; wafer.ai resells kimi at skewed prices.
    "kimi-k3.1-pro": { provider: "moonshotai", model: "kimi-k3.1-pro" },
    "kimi-k3": { provider: "moonshotai", model: "kimi-k3" },
    "kimi-k3.1-pro-highspeed": { provider: "moonshotai", model: "kimi-k3.1-pro-highspeed" },
  },
  // auto/max-model are virtual routing tiers with no models.dev entity; exclude
  // them explicitly rather than relying on the unmapped path, which now offers
  // every model with a `*` marker.
  excluded_models: ["space-bunny", "hy3", "hy3-x", "auto", "max-model"],
  package_version: DEFAULT_PACKAGE_VERSION,
  overwrite_config: false,
  refresh_minutes: 10,
  auto_activities: true,
  model_context_k: 500,
  model_output_k: 64,
}

export const CONFIG_FILE_NAME = "codebuddy-quota.json"

/**
 * State sections stored beside the editable settings in `codebuddy-quota.json`.
 * Keeping them in one file means the plugin no longer scatters credentials,
 * check-in history and rate-limit notices across `~/.config/opencode`.
 */
export const QUOTA_STATE_SECTIONS = ["auth", "checkin", "travel", "ratelimit"] as const
export type QuotaStateSection = (typeof QUOTA_STATE_SECTIONS)[number]

const emptyState = (): Record<QuotaStateSection, unknown> => ({
  auth: { accounts: { cn: [], intl: [] }, activeId: { cn: null, intl: null }, aliases: {} },
  checkin: {},
  travel: {},
  ratelimit: { entries: [] },
})

/** Pick the state sections present in a parsed file, ignoring malformed values. */
function stateSections(parsed: Record<string, unknown>): Partial<Record<QuotaStateSection, unknown>> {
  const out: Partial<Record<QuotaStateSection, unknown>> = {}
  for (const section of QUOTA_STATE_SECTIONS) {
    if (isRecord(parsed[section])) out[section] = parsed[section]
  }
  return out
}

/**
 * This plugin's own version from its package.json. Config files record it as
 * `plugin_version` so an upgrade that changes defaults can refresh opted-in
 * files without a separate version counter to maintain by hand.
 */
export function pluginVersion(): string {
  const pkg = JSON.parse(readFileSync(join(import.meta.dir, "..", "..", "package.json"), "utf8")) as {
    version?: unknown
  }
  return typeof pkg.version === "string" ? pkg.version : "0.0.0"
}

/** `$XDG_CONFIG_HOME/opencode`, or `~/.config/opencode` when it is unset. */
export function configDir(
  env: Record<string, string | undefined> = process.env,
  home: string = homedir(),
): string {
  const xdg = env.XDG_CONFIG_HOME
  if (xdg) return join(xdg, "opencode")
  return join(home, ".config", "opencode")
}

/** `$XDG_CONFIG_HOME/opencode/codebuddy-quota.json`, or `~/.config/opencode/...` by default, beside the user's `opencode.json(c)`. */
export function configPath(home: string = homedir()): string {
  return join(configDir(undefined, home), CONFIG_FILE_NAME)
}

export interface EnsureConfigDeps {
  configPath?: string
  exists?: (path: string) => boolean
  readFile?: (path: string) => string
  mkdir?: (dir: string) => void
  writeFile?: (path: string, content: string) => void
  /** Called with the old text before an opt-in rewrite. Defaults to a single `.bak` copy, overwritten on each upgrade. */
  backup?: (path: string, content: string) => void
}

export interface EnsureConfigResult {
  path: string
  /** The file did not exist and was created from the defaults. */
  created: boolean
  /** An opted-in file was behind and got rewritten from the defaults. */
  upgraded: boolean
}

/**
 * Writes an editable copy of the defaults next to `opencode.json(c)` when the
 * user has none. The file must be discoverable: the plugin directory would hide
 * it behind a package install.
 *
 * An existing file is the user's, not ours. It is only rewritten when the user
 * opted in with `overwrite_config: true` AND its `plugin_version` is behind this
 * release; the previous copy is saved as `.bak`. Comparing the plugin's own
 * version means defaults are refreshed whenever the plugin is upgraded.
 *
 * A failed mkdir/write or an unreadable file throws; the plugin's setup wraps
 * this call and falls back to the built-in defaults so startup never breaks.
 */
export function ensureConfigFile(deps: EnsureConfigDeps = {}): EnsureConfigResult {
  const path = deps.configPath ?? configPath()
  const exists = deps.exists ?? existsSync
  const currentVersion = pluginVersion()
  const write = deps.writeFile ?? ((p: string, content: string) => writeFileSync(p, content, "utf8"))
  // The opt-in flag is the one key a rewrite must carry over: dropping it would
  // silently unsubscribe the file from future upgrades.
  // Same layout as a settings write: models sorted, one mapping per line.
  const render = (overwrite: boolean, state: Partial<Record<QuotaStateSection, unknown>> = {}) =>
    serializeConfig({
      ...DEFAULT_CONFIG,
      overwrite_config: overwrite,
      plugin_version: currentVersion,
      ...emptyState(),
      ...state,
    })

  if (exists(path)) {
    const read = deps.readFile ?? ((p: string) => readFileSync(p, "utf8"))
    let content: string
    try {
      content = read(path)
    } catch {
      return { path, created: false, upgraded: false }
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(content)
    } catch {
      return { path, created: false, upgraded: false }
    }
    if (!isRecord(parsed) || parsed.overwrite_config !== true) {
      return { path, created: false, upgraded: false }
    }
    // A missing or malformed pin counts as behind: the user asked to follow the
    // shipped defaults, so there is nothing to preserve.
    if (!isOlderVersion(parsed.plugin_version, currentVersion)) {
      return { path, created: false, upgraded: false }
    }
    const backup = deps.backup ?? ((p: string, old: string) => writeFileSync(`${p}.bak`, old, "utf8"))
    try {
      backup(path, content)
    } catch {
      // The rewrite is what was asked for; a failed backup must not block it.
    }
    // The settings rewrite must not drop plugin state: credentials, check-in
    // history and rate-limit notices live in the same file now.
    const state = stateSections(parsed)
    write(path, render(true, state))
    return { path, created: false, upgraded: true }
  }

  const mkdir = deps.mkdir ?? ((dir: string) => mkdirSync(dir, { recursive: true }))
  mkdir(dirname(path))
  write(path, render(false))
  return { path, created: true, upgraded: false }
}

/**
 * True when `candidate` is a semver older than `current`. Only the numeric
 * major/minor/patch segments are compared; pre-release and build metadata
 * (`0.1.4-rc.1`, `+build`) are ignored, so an rc and its final are equal.
 * A malformed candidate counts as behind.
 */
function isOlderVersion(candidate: unknown, current: string): boolean {
  if (typeof candidate !== "string" || !isVersion(candidate)) return true
  const segments = (v: string) => v.split(/[-+]/, 1)[0].split(".").map(Number)
  const left = segments(candidate)
  const right = segments(current)
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const a = left[i] ?? 0
    const b = right[i] ?? 0
    if (a < b) return true
    if (a > b) return false
  }
  return false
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

/** Only an integer in 1..30 is accepted; everything else keeps the default. */
function refreshMinutes(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 30
    ? value
    : undefined
}

/** Only an integer in 1..20000 (thousands of tokens) is accepted. */
function limitK(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 20000
    ? value
    : undefined
}

export interface LoadConfigDeps {
  configPath?: string
  readFile?: (path: string) => string
}

/** Read and parse the combined quota file. Null when missing, unreadable, or not a JSON object. */
export function readQuotaFile(
  path: string = configPath(),
  readFile?: (p: string) => string,
): Record<string, unknown> | null {
  const read = readFile ?? ((p: string) => readFileSync(p, "utf8"))
  let parsed: unknown
  try {
    parsed = JSON.parse(read(path))
  } catch {
    return null
  }
  return isRecord(parsed) ? parsed : null
}

export interface QuotaSectionDeps {
  configPath?: string
  readFile?: (p: string) => string
  writeFile?: (p: string, c: string) => void
  mkdir?: (d: string) => void
  exists?: (p: string) => boolean
  /** Atomic replace: write a temp file in the same directory, then rename. */
  rename?: (from: string, to: string) => void
  /** Tighten the written file's mode (no-op where POSIX modes do not exist). */
  chmod?: (p: string, mode: number) => void
}

/** The outcome of a section write; never throws. */
export interface QuotaSectionWriteResult {
  ok: boolean
  error?: string
}

/**
 * Read-modify-write one section of `codebuddy-quota.json` while preserving every
 * other key and section. A malformed file or an unreadable existing file stops
 * the write so another store's data is never wiped.
 */
export function updateQuotaSection(
  section: QuotaStateSection,
  mutate: (current: unknown, whole: Record<string, unknown>) => unknown,
  deps: QuotaSectionDeps = {},
): QuotaSectionWriteResult {
  const path = deps.configPath ?? configPath()
  const read = deps.readFile ?? ((p: string) => readFileSync(p, "utf8"))
  const write = deps.writeFile ?? ((p: string, c: string) => writeFileSync(p, c, "utf8"))
  const mkdir = deps.mkdir ?? ((d: string) => { mkdirSync(d, { recursive: true }) })
  const exists = deps.exists ?? existsSync

  let whole: Record<string, unknown>
  let text: string
  try {
    text = read(path)
    const parsed: unknown = JSON.parse(text)
    if (!isRecord(parsed)) return { ok: false, error: "config file is not a JSON object" }
    whole = parsed
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT" && !exists(path)) {
      whole = {}
    } else {
      return {
        ok: false,
        error: (error as Error)?.name === "SyntaxError" ? "config file is not valid JSON" : "cannot read config file",
      }
    }
  }

  const nextSection = mutate(whole[section], whole)
  const next: Record<string, unknown> = { ...whole, [section]: nextSection }
  const content = serializeConfig(next as ConfigFile)
  if (deps.writeFile) {
    // In-memory/test writer: no filesystem semantics to preserve.
    try {
      write(path, content)
      return { ok: true }
    } catch (error) {
      return { ok: false, error: String((error as Error)?.message ?? error) }
    }
  }
  try {
    mkdir(dirname(path))
    // Atomic replace: a crash mid-write cannot truncate the combined file that
    // now holds credentials and settings. The temp file lives beside the target
    // so rename stays on the same volume.
    const chmod = deps.chmod ?? ((p: string, mode: number) => chmodSync(p, mode))
    const rename = deps.rename ?? renameSync
    const tmp = `${path}.tmp-${process.pid}-${Date.now()}-${randomBytes(6).toString("hex")}`
    writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 })
    try { chmod(tmp, 0o600) } catch { /* no-op where POSIX modes do not exist */ }
    rename(tmp, path)
    // Existing files created before the merge may still be 0644; tighten too.
    try { chmod(path, 0o600) } catch { /* no-op where POSIX modes do not exist */ }
    return { ok: true }
  } catch (error) {
    return { ok: false, error: String((error as Error)?.message ?? error) }
  }
}

/** Best-effort removal of a legacy per-store file after it was folded into the combined file. */
export function removeLegacyFile(path: string): void {
  try {
    unlinkSync(path)
  } catch {
    // Missing or locked: leaving a stale legacy file is harmless; it is only a migration input.
  }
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
  const overwrite = typeof parsed.overwrite_config === "boolean" ? parsed.overwrite_config : undefined
  // Prefer the current field; a config written before the rename only has the
  // legacy `auto_checkin`, which must keep working without a migration step.
  const autoActivities =
    typeof parsed.auto_activities === "boolean" ? parsed.auto_activities
    : typeof parsed.auto_checkin === "boolean" ? parsed.auto_checkin
    : DEFAULT_CONFIG.auto_activities

  // Each limit falls back independently; output is then checked against the
  // resolved context so a hand-edited pair can never import nonsensical limits.
  const contextK = limitK(parsed.model_context_k) ?? DEFAULT_CONFIG.model_context_k
  const parsedOutputK = limitK(parsed.model_output_k)
  const outputK =
    parsedOutputK !== undefined && parsedOutputK <= contextK
      ? parsedOutputK
      : Math.min(DEFAULT_CONFIG.model_output_k, contextK)

  return {
    models: models ? { ...DEFAULT_CONFIG.models, ...models } : DEFAULT_CONFIG.models,
    excluded_models: excluded ?? DEFAULT_CONFIG.excluded_models,
    package_version: packageVersion ?? DEFAULT_CONFIG.package_version,
    overwrite_config: overwrite ?? DEFAULT_CONFIG.overwrite_config,
    refresh_minutes: refreshMinutes(parsed.refresh_minutes) ?? DEFAULT_CONFIG.refresh_minutes,
    auto_activities: autoActivities,
    model_context_k: contextK,
    model_output_k: outputK,
  }
}

/** Injected seams for the settings write path; all optional. */
export interface WriteConfigDeps {
  configPath?: string
  readFile?: (path: string) => string
  writeFile?: (path: string, content: string) => void
  mkdir?: (dir: string) => void
  /** Whether the file exists; distinguishes "missing" from "unreadable" on a read failure. */
  exists?: (path: string) => boolean
}

/** The outcome of a settings write: a failure carries a readable reason, never throws. */
export interface WriteConfigResult {
  ok: boolean
  error?: string
}

/**
 * Read the config file, let `mutate` change the one requested field, and write it
 * back. Anything that could corrupt the user's file stops the write: an
 * unparseable file, a failed read of an existing file, or a failed write. Only
 * the fields `mutate` touches change; everything else survives byte-for-byte in
 * value. A missing file starts from the defaults (with `plugin_version`, as
 * `ensureConfigFile` writes) so the first settings write produces a complete file.
 */
/** The config file's shape: the typed settings plus the bookkeeping keys it also stores. */
type ConfigFile = QuotaConfig & Record<string, unknown>

function writeConfigField(
  deps: WriteConfigDeps,
  mutate: (cfg: ConfigFile) => ConfigFile,
): WriteConfigResult {
  const path = deps.configPath ?? configPath()
  const read = deps.readFile ?? ((p: string) => readFileSync(p, "utf8"))
  const write = deps.writeFile ?? ((p: string, c: string) => writeFileSync(p, c, "utf8"))
  const mkdir = deps.mkdir ?? ((d: string) => { mkdirSync(d, { recursive: true }) })
  const exists = deps.exists ?? existsSync

  let base: ConfigFile
  let text: string
  try {
    text = read(path)
  } catch {
    // Only a genuinely missing file may start from the defaults. A file that is
    // there but unreadable (EACCES, lock, …) must never be silently overwritten.
    if (exists(path)) return { ok: false, error: "cannot read config file" }
    text = JSON.stringify({ plugin_version: pluginVersion() })
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, error: "config file is not valid JSON" }
  }
  if (!isRecord(parsed)) return { ok: false, error: "config file is not a JSON object" }
  // Keep every key the file already had (plugin_version, overwrite_config, …),
  // layering the defaults underneath so a partial file loses nothing.
  base = { ...DEFAULT_CONFIG, ...(parsed as ConfigFile) }

  const next = mutate(base)
  try {
    mkdir(dirname(path))
    write(path, serializeConfig(next))
    return { ok: true }
  } catch (error) {
    return { ok: false, error: String((error as Error)?.message ?? error) }
  }
}

/**
 * Render the config for disk. `models` is the one field users scan by eye: its
 * entries are sorted by id and each mapping sits on one compact line, while
 * every other field keeps the usual two-space layout.
 *
 * The models object is serialised to a placeholder string first, then swapped
 * for the real block after `JSON.stringify` lays out the rest. A sentinel is
 * used instead of bracket scanning so a `{`/`}` inside a string value cannot
 * confuse it; the sentinel is unique and never appears in user data.
 */
function serializeConfig(cfg: ConfigFile): string {
  const models = isRecord(cfg.models) ? cfg.models : undefined
  if (!models) return `${JSON.stringify(cfg, null, 2)}\n`
  const SENTINEL = "__codebuddy_models_placeholder__"
  const withPlaceholder: Record<string, unknown> = { ...cfg, models: SENTINEL }
  const body = JSON.stringify(withPlaceholder, null, 2)
  const token = `"${SENTINEL}"`
  const at = body.indexOf(token)
  // Fallback: never emit an invalid file if the placeholder ever went missing.
  if (at === -1) return `${JSON.stringify(cfg, null, 2)}\n`
  return `${body.slice(0, at)}${renderModels(models)}${body.slice(at + token.length)}\n`
}

/** `{ "id": { "provider": "…", "model": "…" }, … }`, ids ascending, one per line. */
function renderModels(models: Record<string, unknown>): string {
  const ids = Object.keys(models).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  if (ids.length === 0) return "{}"
  const lines = ids.map((id) => `    ${JSON.stringify(id)}: ${JSON.stringify(models[id]) ?? "null"}`)
  return `{\n${lines.join(",\n")}\n  }`
}

/** Write `refresh_minutes`; only an integer in 1..30 is accepted. */
export function setRefreshMinutes(deps: WriteConfigDeps, value: number): WriteConfigResult {
  if (refreshMinutes(value) === undefined) {
    return { ok: false, error: "refresh_minutes must be an integer from 1 to 30" }
  }
  return writeConfigField(deps, (cfg) => ({ ...cfg, refresh_minutes: value }))
}

/** Add or replace one model's models.dev mapping; provider and model must be non-empty. */
export function setModelMapping(
  deps: WriteConfigDeps,
  codebuddyId: string,
  mapping: ModelMapping,
): WriteConfigResult {
  if (!codebuddyId || !mapping.provider || !mapping.model) {
    return { ok: false, error: "codebuddyId, provider and model are all required" }
  }
  return writeConfigField(deps, (cfg) => ({
    ...cfg,
    models: { ...cfg.models, [codebuddyId]: mapping },
  }))
}

/** Add or remove one model from `excluded_models`, deduping on add. */
export function setModelExcluded(
  deps: WriteConfigDeps,
  codebuddyId: string,
  excluded: boolean,
): WriteConfigResult {
  if (!codebuddyId) {
    return { ok: false, error: "codebuddyId is required" }
  }
  return writeConfigField(deps, (cfg) => {
    // A hand-edited config may carry a non-array here; treat it as absent
    // rather than throwing out of writeConfigField's write guard.
    const list = Array.isArray(cfg.excluded_models)
      ? cfg.excluded_models
      : DEFAULT_CONFIG.excluded_models
    return {
      ...cfg,
      excluded_models: excluded
        ? [...new Set([...list, codebuddyId])]
        : list.filter((id) => id !== codebuddyId),
    }
  })
}

/**
 * Write refresh_minutes, overwrite_config, auto_activities and optionally the
 * model limits in one pass. The handler fills the untouched fields from the
 * disk snapshot, so a single read→mutate→write persists the caller's one change
 * without disturbing the others.
 */
export function setSettings(
  deps: WriteConfigDeps,
  minutes: number,
  overwriteConfig: boolean,
  autoActivities: boolean,
  contextK?: number,
  outputK?: number,
): WriteConfigResult {
  if (refreshMinutes(minutes) === undefined) {
    return { ok: false, error: "refresh_minutes must be an integer from 1 to 30" }
  }
  let limits: { model_context_k: number; model_output_k: number } | undefined
  if (contextK !== undefined || outputK !== undefined) {
    // Fill an omitted limit from disk so a partial update never resets the
    // other one to the shipped default.
    const disk = readQuotaFile(deps.configPath ?? configPath(), deps.readFile)
    const nextContextK = limitK(contextK ?? disk?.model_context_k ?? DEFAULT_CONFIG.model_context_k)
    const nextOutputK = limitK(outputK ?? disk?.model_output_k ?? DEFAULT_CONFIG.model_output_k)
    if (nextContextK === undefined || nextOutputK === undefined || nextOutputK > nextContextK) {
      return {
        ok: false,
        error: "model_context_k and model_output_k must be integers from 1 to 20000 with output <= context",
      }
    }
    limits = { model_context_k: nextContextK, model_output_k: nextOutputK }
  }
  return writeConfigField(deps, (cfg) => ({
    ...cfg,
    refresh_minutes: minutes,
    overwrite_config: overwriteConfig,
    auto_activities: autoActivities,
    ...limits,
  }))
}
