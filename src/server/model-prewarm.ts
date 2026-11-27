import { readdirSync, readFileSync, statSync, unlinkSync } from "node:fs"
import { join, sep } from "node:path"
import { MODEL_CACHE_DIR, type LocalEmbedding } from "./embedding-local"
import {
  fetchOfficialHashes,
  FLAGS_VERSION,
  readReadyFlag,
  sha256Of,
  verifyCache,
  writeReadyFlag,
  type ReadyFlag,
} from "./model-cache"

export interface PrewarmDeps {
  model: string
  /** Must trigger the real (memoised) build and resolve to the ready embedder. */
  build: () => Promise<LocalEmbedding>
  /**
   * Invoked after bad files are deleted, before the rebuild. Lets the builder
   * drop any memoised pipeline that would otherwise skip the re-download.
   */
  onCacheRepair?: () => void
  fetchImpl?: typeof fetch
  cacheDir?: string
  listFiles?: (dir: string) => string[]
  hashFile?: (path: string) => string
  log?: (s: string) => void
}

/** Remove only the files the Hub disagrees with. A missing path is not a failure. */
function deleteBadFiles(paths: string[], log: (s: string) => void): void {
  for (const path of paths) {
    try {
      unlinkSync(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        log(`[local-embedding-prewarm] could not delete ${path}: ${String(error)}`)
      }
    }
  }
}

/** A flag is a performance hint; failing to persist it must not fail prewarm. */
function saveFlag(flag: ReadyFlag, cacheDir: string, log: (s: string) => void): void {
  try {
    writeReadyFlag(flag, { cacheDir })
  } catch (error) {
    log(`[local-embedding-prewarm] could not write ready flag: ${String(error)}`)
  }
}

/**
 * Warm the local model cache before serving requests: verify against the Hub,
 * download via `build`, and only then persist a ready flag. A corrupt cache is
 * repaired once (bad files deleted, then rebuilt); if it still does not verify,
 * the already-built embedder is returned so requests still work but the flag is
 * left absent so the next process retries. Failures are logged and rethrown for
 * the caller to swallow — prewarm never blocks startup.
 */
export async function warmLocalModel(deps: PrewarmDeps): Promise<LocalEmbedding> {
  const cacheDir = deps.cacheDir ?? MODEL_CACHE_DIR
  const log = deps.log ?? console.warn
  // `readdirSync` with `recursive` yields paths relative to `dir`. Two seams
  // are needed to match the Hub's nested `rfilename` keys exactly: drop directory
  // entries (which `verifyCache` would mistake for stray files) and use forward
  // slashes on Windows, where `readdirSync` emits `\` but the Hub emits `/`.
  const listFiles =
    deps.listFiles ??
    ((dir: string) =>
      readdirSync(dir, { recursive: true, withFileTypes: false, encoding: "utf8" })
        .filter((rel) => {
          try {
            return statSync(join(dir, rel)).isFile()
          } catch {
            return false
          }
        })
        .map((rel) => (sep === "/" ? rel : rel.split(sep).join("/"))))
  const hashFile = deps.hashFile ?? ((path: string) => sha256Of(readFileSync(path)))

  try {
    // A previously verified flag for this same model means transformers.js
    // reads straight from its FS cache: no Hub lookup, no re-hashing, just
    // trigger the local build. A flag naming another model is stale — the
    // configured model changed — so fall through and verify the new one.
    const readyFlag = readReadyFlag({ cacheDir })
    if (readyFlag && readyFlag.model === deps.model) {
      return await deps.build()
    }

    const official = await fetchOfficialHashes(deps.model, { fetchImpl: deps.fetchImpl })
    let embedder = await deps.build()

    const flag: ReadyFlag = {
      version: FLAGS_VERSION,
      model: deps.model,
      revision: official.revision,
      hashes: official.hashes,
    }
    const verify = () =>
      verifyCache({ cacheDir, model: deps.model, official: official.hashes, listFiles, hashFile })

    let result = verify()
    if (!result.ok) {
      deleteBadFiles(result.badFiles, log)
      // A memoised embedder points at the files just deleted; without this the
      // rebuild would reuse it and re-verification could never recover.
      deps.onCacheRepair?.()
      embedder = await deps.build()
      result = verify()
    }

    if (result.ok) {
      saveFlag(flag, cacheDir, log)
    } else {
      log(`[local-embedding-prewarm] verification failed after retry for ${deps.model}; ready flag not written`)
    }
    return embedder
  } catch (error) {
    log(`[local-embedding-prewarm] prewarm failed for ${deps.model}: ${String(error)}`)
    throw error
  }
}
