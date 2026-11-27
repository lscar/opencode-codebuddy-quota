import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"

/** A verified local model cache, persisted across process restarts. */
export interface ReadyFlag {
  version: number
  model: string
  revision: string
  /** filename -> official HuggingFace sha256 */
  hashes: Record<string, string>
}

/** Bump this when `ReadyFlag` changes shape; old flags are then treated as absent. */
export const FLAGS_VERSION = 1

function readyFlagPath(cacheDir: string): string {
  return join(cacheDir, "ready.json")
}

/**
 * transformers.js FS cache stores a model's files directly under
 * `path.join(env.cacheDir, pathJoin(modelId, filename))` — no `models--`
 * prefix and no `blobs/` subdirectory.
 */
function modelDir(cacheDir: string, model: string): string {
  return join(cacheDir, model)
}

function isReadyFlag(value: unknown): value is ReadyFlag {
  if (typeof value !== "object" || value === null) return false
  const flag = value as Record<string, unknown>
  if (flag.version !== FLAGS_VERSION) return false
  if (typeof flag.model !== "string" || typeof flag.revision !== "string") return false
  if (typeof flag.hashes !== "object" || flag.hashes === null || Array.isArray(flag.hashes)) return false
  return Object.values(flag.hashes).every((hash) => typeof hash === "string")
}

/**
 * A missing, corrupt or outdated flag is indistinguishable from "never warmed":
 * the caller retries instead of trusting a half-written marker. Never throws.
 */
export function readReadyFlag(deps: { cacheDir: string }): ReadyFlag | null {
  try {
    const raw = readFileSync(readyFlagPath(deps.cacheDir), "utf8")
    const parsed: unknown = JSON.parse(raw)
    return isReadyFlag(parsed) ? parsed : null
  } catch {
    return null
  }
}

/** Commit via rename so a reader never observes a partially written flag. */
export function writeReadyFlag(flag: ReadyFlag, deps: { cacheDir: string }): void {
  const path = readyFlagPath(deps.cacheDir)
  const tmp = `${path}.tmp.${process.pid}`
  mkdirSync(deps.cacheDir, { recursive: true })
  try {
    writeFileSync(tmp, JSON.stringify(flag, null, 2))
    renameSync(tmp, path)
  } catch (error) {
    try { unlinkSync(tmp) } catch { /* nothing to clean up */ }
    throw error
  }
}

/** Ask the Hub for the authoritative sha256 of every LFS-backed model file. */
export async function fetchOfficialHashes(
  model: string,
  deps: { fetchImpl?: typeof fetch } = {},
): Promise<{ revision: string; hashes: Record<string, string> }> {
  const doFetch = deps.fetchImpl ?? fetch
  const res = await doFetch(`https://huggingface.co/api/models/${model}?blobs=true`)
  if (!res.ok) throw new Error(`HuggingFace hash lookup failed for ${model}: HTTP ${res.status}`)
  const json = (await res.json()) as {
    sha?: string
    siblings?: { rfilename?: string; lfs?: { sha256?: string } }[]
  }
  const hashes: Record<string, string> = {}
  for (const sibling of json.siblings ?? []) {
    const sha256 = sibling.lfs?.sha256
    if (typeof sibling.rfilename === "string" && typeof sha256 === "string" && sha256 !== "") {
      hashes[sibling.rfilename] = sha256
    }
  }
  return { revision: typeof json.sha === "string" ? json.sha : "main", hashes }
}

export interface VerifyCacheDeps {
  cacheDir: string
  model: string
  official: Record<string, string>
  listFiles: (dir: string) => string[]
  hashFile: (path: string) => string
}

/**
 * Only LFS-backed files (those with an official sha256 from the Hub) are verified:
 * each must be present locally with the expected hash. Small non-LFS files have
 * no official hash and are deliberately ignored, never treated as bad. Bad
 * entries are returned as full paths so the caller can delete them and re-download.
 */
export function verifyCache(deps: VerifyCacheDeps): { ok: boolean; badFiles: string[] } {
  const dir = modelDir(deps.cacheDir, deps.model)
  let files: string[]
  try {
    files = deps.listFiles(dir)
  } catch {
    return { ok: false, badFiles: [] }
  }

  const local = new Set(files)
  const badFiles: string[] = []
  for (const [filename, expectedHash] of Object.entries(deps.official)) {
    const path = join(dir, filename)
    if (!local.has(filename)) {
      badFiles.push(path)
      continue
    }
    let actualHash: string
    try {
      actualHash = deps.hashFile(path)
    } catch {
      badFiles.push(path)
      continue
    }
    if (actualHash !== expectedHash) badFiles.push(path)
  }

  return { ok: badFiles.length === 0, badFiles }
}

/** Content hash used by the default `hashFile` seam in callers. */
export function sha256Of(contents: string | Buffer): string {
  return createHash("sha256").update(contents).digest("hex")
}
