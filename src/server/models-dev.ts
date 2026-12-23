import { DatabaseSync } from "node:sqlite"
import { homedir } from "node:os"
import { join } from "node:path"
import { gunzipSync } from "node:zlib"
import type { ModelsDevCatalog, ModelsDevEntry } from "./pricing"

/**
 * Reads the models.dev catalog OpenCode keeps in its own database.
 *
 * OpenCode stores it under `models-dev:v10:catalog` as a JSON object whose
 * `base` field is gzip+base64 of an array of providers. Everything here is
 * best-effort: a missing database, a schema change, or a locked file must
 * degrade to "no prices" rather than break the plugin. The version and status
 * are reported so the settings page can tell the user when a newer OpenCode
 * ships a catalog shape this plugin cannot read.
 */

export const SUPPORTED_CATALOG_VERSION = "v10"

const CATALOG_KEY = `models-dev:${SUPPORTED_CATALOG_VERSION}:catalog`
const DB_FILE = "opencode.db"
/** Long enough to ride out another process's write lock, short enough not to stall a transform. */
const BUSY_TIMEOUT_MS = 2_000

export type CatalogStatus = "ok" | "missing" | "version-mismatch" | "unreadable"

export interface CatalogReadResult {
  catalog: ModelsDevCatalog | null
  status: CatalogStatus
  catalogVersion: string | null
}

/**
 * OpenCode's data directory. Mirrors its own precedence so a relocated install
 * is picked up without configuration.
 */
export function storageDir(
  env: Record<string, string | undefined> = process.env,
  home: string = homedir(),
): string {
  const explicit = env.OPENCODE_STORAGE_DIR
  if (explicit) return explicit
  const xdg = env.XDG_DATA_HOME
  if (xdg) return join(xdg, "opencode")
  return join(home, ".local", "share", "opencode")
}

/** The outer `version` field (e.g. `2.6.6`) — a data version, not the schema version. */
export function catalogVersionOf(value: string): string | null {
  try {
    const outer = JSON.parse(value) as { version?: unknown }
    return typeof outer?.version === "string" && outer.version ? outer.version : null
  } catch {
    return null
  }
}

/** The schema version suffix of a `models-dev:vN:catalog` key, or null. */
function versionOfKey(key: string): number | null {
  const m = /^models-dev:v(\d+):catalog$/.exec(key)
  return m ? Number(m[1]) : null
}

/** Map one v10 cost entry onto the shape `pricing.ts` already consumes. */
function toEntry(model: {
  name?: unknown
  modelID?: unknown
  id?: unknown
  cost?: unknown
  capabilities?: unknown
}): ModelsDevEntry {
  const entry: ModelsDevEntry = {}
  if (typeof model.name === "string") entry.name = model.name
  const costs = Array.isArray(model.cost) ? model.cost : []
  const c = costs[0] as
    | { input?: unknown; output?: unknown; cache?: { read?: unknown; write?: unknown } }
    | undefined
  if (c && typeof c === "object") {
    const input: { price?: number; cache?: { read?: number; write?: number } } = {}
    if (typeof c.input === "number") input.price = c.input
    if (c.cache && typeof c.cache === "object") {
      const cache: { read?: number; write?: number } = {}
      if (typeof c.cache.read === "number") cache.read = c.cache.read
      if (typeof c.cache.write === "number") cache.write = c.cache.write
      input.cache = cache
    }
    const output: { price?: number } = {}
    if (typeof c.output === "number") output.price = c.output
    entry.cost = { text: { input, output } }
  }
  if (model.capabilities && typeof model.capabilities === "object") {
    entry.capabilities = model.capabilities as ModelsDevEntry["capabilities"]
  }
  return entry
}

/** `{updatedAt,base,...}` → the internal catalog, or null when either layer is unparseable. */
export function parseCatalogValue(value: string): ModelsDevCatalog | null {
  try {
    const outer = JSON.parse(value) as { base?: unknown }
    if (typeof outer?.base !== "string") return null
    const decoded = gunzipSync(Buffer.from(outer.base, "base64")).toString("utf8")
    const array = JSON.parse(decoded) as unknown
    if (!Array.isArray(array)) return null

    const catalog: ModelsDevCatalog = {}
    for (const provider of array) {
      if (!provider || typeof provider !== "object") continue
      const p = provider as { info?: { id?: unknown; name?: unknown }; models?: unknown }
      const id = p.info?.id
      if (typeof id !== "string" || !id) continue
      const models: Record<string, ModelsDevEntry> = {}
      if (Array.isArray(p.models)) {
        for (const model of p.models) {
          if (!model || typeof model !== "object") continue
          const m = model as { id?: unknown; modelID?: unknown }
          const modelId = typeof m.modelID === "string" ? m.modelID : m.id
          if (typeof modelId !== "string" || !modelId) continue
          models[modelId] = toEntry(m)
        }
      }
      const providerEntry: { name?: string; models: Record<string, ModelsDevEntry> } = { models }
      if (typeof p.info?.name === "string") providerEntry.name = p.info.name
      catalog[id] = providerEntry
    }
    return catalog
  } catch {
    return null
  }
}

export interface ReadCatalogDeps {
  dbPath?: string
  /** Seam for tests: given the database path and key, return the raw `kv.value` or null. */
  readValue?: (dbPath: string, key: string) => string | null
  /** Seam for tests: list the models-dev catalog keys present in `kv`. */
  listKeys?: (dbPath: string) => string[]
}

function keysFromDatabase(dbPath: string): string[] {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    db.exec(`pragma busy_timeout = ${BUSY_TIMEOUT_MS}`)
    const rows = db
      .prepare("select key from kv where key like 'models-dev:%:catalog'")
      .all() as Array<{ key?: unknown }>
    return rows.map((r) => (typeof r.key === "string" ? r.key : "")).filter(Boolean)
  } finally {
    db.close()
  }
}

function valueFromDatabase(dbPath: string, key: string): string | null {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    db.exec(`pragma busy_timeout = ${BUSY_TIMEOUT_MS}`)
    const row = db.prepare("select value from kv where key = ?").get(key) as { value?: unknown } | undefined
    return typeof row?.value === "string" ? row.value : null
  } finally {
    db.close()
  }
}

/** Read the catalog and report its status without ever throwing. */
export function readCatalog(deps: ReadCatalogDeps = {}): CatalogReadResult {
  const dbPath = deps.dbPath ?? join(storageDir(), DB_FILE)
  const listKeys = deps.listKeys ?? keysFromDatabase
  const readValue = deps.readValue ?? valueFromDatabase

  let keys: string[]
  try {
    keys = listKeys(dbPath)
  } catch {
    return { catalog: null, status: "missing", catalogVersion: null }
  }

  if (!keys.includes(CATALOG_KEY)) {
    // No supported key: if another version exists, tell the user which one so the
    // settings page can show both the supported and the loaded version.
    const versions = keys.map(versionOfKey).filter((n): n is number => n !== null)
    if (versions.length === 0) return { catalog: null, status: "missing", catalogVersion: null }
    const highest = Math.max(...versions)
    const key = keys.find((k) => versionOfKey(k) === highest)!
    let version = `v${highest}`
    try {
      const raw = readValue(dbPath, key)
      const outer = raw ? catalogVersionOf(raw) : null
      if (outer) version = `${version}（${outer}）`
    } catch {
      // The key suffix alone is still a useful version hint.
    }
    return { catalog: null, status: "version-mismatch", catalogVersion: version }
  }

  let raw: string | null
  try {
    raw = readValue(dbPath, CATALOG_KEY)
  } catch {
    return { catalog: null, status: "unreadable", catalogVersion: `v${SUPPORTED_CATALOG_VERSION.substring(1)}` }
  }
  const catalog = raw ? parseCatalogValue(raw) : null
  const version = `v${SUPPORTED_CATALOG_VERSION.substring(1)}`
  if (!catalog) return { catalog: null, status: "unreadable", catalogVersion: version }
  const outer = catalogVersionOf(raw!)
  return { catalog, status: "ok", catalogVersion: outer ? `${version}（${outer}）` : version }
}

/** The catalog only, for model import and buildModels. Never throws. */
export function readModelsDevCatalog(deps: ReadCatalogDeps = {}): ModelsDevCatalog | null {
  return readCatalog(deps).catalog
}
