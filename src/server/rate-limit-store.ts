import { join } from "node:path"
import { readFileSync, writeFileSync } from "node:fs"
import type { RateLimitInfo, Site } from "../shared"
import { configDir } from "./config"

/** The full record kept on disk; the GUI only receives the 4-field RateLimitInfo. */
export type StoredRateLimitInfo = RateLimitInfo & { retryAfter: string | null; at: number }

export interface RateLimitStore {
  record(site: Site, model: string, input: { message: string; retryAfter: string | null; at: number }): void
  list(site: Site): StoredRateLimitInfo[]
  clear(site: Site, model: string): void
}

export interface RateLimitStoreDeps {
  path?: string
  readFile?: (path: string) => string
  writeFile?: (path: string, content: string) => void
  now?: () => number
}

const SECONDS = /(\d+)\s*(秒|s|sec|seconds)/i
const MINUTES = /(\d+)\s*(分|分钟|m|min|minutes)/i

/**
 * Resolve the moment a 429 lifts: retry-after first (integer seconds or an HTTP
 * date), then a relative-time phrase in the upstream message, else null (the
 * notice stays until a successful request clears it).
 */
export function parseUnlockAt(retryAfter: string | null, message: string, now: number): number | null {
  if (retryAfter) {
    if (/^\d+$/.test(retryAfter.trim())) {
      return now + Number(retryAfter.trim()) * 1000
    }
    const parsed = Date.parse(retryAfter)
    if (Number.isFinite(parsed)) return parsed
  }
  const min = MINUTES.exec(message)
  if (min) return now + Number(min[1]) * 60_000
  const sec = SECONDS.exec(message)
  if (sec) return now + Number(sec[1]) * 1000
  return null
}

export function createRateLimitStore(deps: RateLimitStoreDeps = {}): RateLimitStore {
  const path = deps.path ?? join(configDir(), "codebuddy-quota-ratelimit.json")
  const read = deps.readFile ?? ((p: string) => readFileSync(p, "utf8"))
  const write = deps.writeFile ?? ((p: string, s: string) => writeFileSync(p, s, "utf8"))
  const now = deps.now ?? Date.now

  const load = (): StoredRateLimitInfo[] => {
    try {
      const parsed = JSON.parse(read(path)) as { entries?: unknown }
      if (!Array.isArray(parsed.entries)) return []
      return parsed.entries.filter(
        (e): e is StoredRateLimitInfo =>
          !!e &&
          typeof e === "object" &&
          (e as StoredRateLimitInfo).site !== undefined &&
          typeof (e as StoredRateLimitInfo).model === "string" &&
          typeof (e as StoredRateLimitInfo).message === "string",
      )
    } catch {
      return []
    }
  }

  const save = (entries: StoredRateLimitInfo[]) => {
    try {
      write(path, JSON.stringify({ entries }, null, 2))
    } catch {
      // A rate-limit notice is best-effort; a failed write must not affect the proxy.
    }
  }

  const matches = (e: StoredRateLimitInfo, site: Site, model: string) =>
    e.site === site && e.model === model

  return {
    record(site, model, input) {
      const entries = load().filter((e) => !matches(e, site, model))
      entries.push({
        site,
        model,
        message: input.message,
        retryAfter: input.retryAfter,
        at: input.at,
        unlockAt: parseUnlockAt(input.retryAfter, input.message, now()),
      })
      save(entries)
    },
    list(site) {
      return load()
        .filter((e) => e.site === site)
        .filter((e) => e.unlockAt === null || e.unlockAt > now())
        .sort((a, b) => (a.unlockAt ?? Infinity) - (b.unlockAt ?? Infinity))
    },
    clear(site, model) {
      save(load().filter((e) => !matches(e, site, model)))
    },
  }
}
