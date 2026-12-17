import { dirname, join } from "node:path"
import { readFileSync, writeFileSync } from "node:fs"
import type { RateLimitInfo, Site } from "../shared"
import { configPath, removeLegacyFile, updateQuotaSection } from "./config"

/** The full record kept on disk; the GUI only receives the RateLimitInfo fields. */
export type StoredRateLimitInfo = RateLimitInfo & { retryAfter: string | null; at: number }

export interface RateLimitStore {
  record(site: Site, accountId: string, model: string, input: { message: string; retryAfter: string | null; at: number }): void
  list(site: Site, accountId: string): StoredRateLimitInfo[]
  clear(site: Site, accountId: string, model: string): void
}

export interface RateLimitStoreDeps {
  path?: string
  readFile?: (path: string) => string
  writeFile?: (path: string, content: string) => void
  now?: () => number
  /** Directory override for tests; when absent the real combined file is used. */
  dir?: string
}

export const LEGACY_RATELIMIT_FILENAME = "codebuddy-quota-ratelimit.json"

function legacyPath(dir?: string): string {
  return join(dir ?? dirname(configPath()), LEGACY_RATELIMIT_FILENAME)
}

function filterEntries(value: unknown): StoredRateLimitInfo[] | null {
  if (!Array.isArray(value)) return null
  return value
    .filter(
      (e): e is StoredRateLimitInfo =>
        !!e &&
        typeof e === "object" &&
        (e as StoredRateLimitInfo).site !== undefined &&
        typeof (e as StoredRateLimitInfo).model === "string" &&
        typeof (e as StoredRateLimitInfo).message === "string",
    )
    // Entries written before account-scoped limits have no accountId. Give
    // them a site-derived placeholder so the old file stays readable; such an
    // entry will only surface for an account whose id equals the site prefix,
    // i.e. effectively never for real accounts, so a stale limit is not shown
    // on an unrelated account after the upgrade.
    .map((e) => ({ ...e, accountId: typeof e.accountId === "string" ? e.accountId : e.site }))
}

const SECONDS = /(\d+)\s*(秒|s|sec|seconds)/i
const MINUTES = /(\d+)\s*(分|分钟|m|min|minutes)/i
/**
 * An absolute reset time such as `2026-12-03 14:38:30 UTC+8`. The upstream
 * writes this instead of a `retry-after` header on model-level limits, so
 * without it the notice would show "解除时间未知". The offset is required and
 * spelled `UTC±H` (or `UTC+0`); the space before the time may be `T`.
 */
const ABSOLUTE = /(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})\s*UTC\s*([+-]?\d{1,2})(?::?(\d{2}))?/i

/** Turn the `UTC±H` capture into an ISO offset like `+08:00`, or null if malformed. */
function utcOffset(sign: string, minutes: string | undefined): string | null {
  const negative = sign.startsWith("-")
  const hours = Number(sign.replace(/^[+-]/, ""))
  const mins = minutes ? Number(minutes) : 0
  // A malformed offset must not silently shift the unlock time by hours.
  if (!Number.isInteger(hours) || hours > 23 || !Number.isInteger(mins) || mins > 59) return null
  const hh = String(hours).padStart(2, "0")
  const mm = String(mins).padStart(2, "0")
  return `${negative ? "-" : "+"}${hh}:${mm}`
}

/**
 * Resolve the moment a 429 lifts: retry-after first (integer seconds or an HTTP
 * date), then an absolute timestamp in the message, then a relative-time phrase,
 * else null (the notice stays until a successful request clears it). An absolute
 * time beats a relative phrase because the upstream may say both ("retry in 5
 * minutes, reset at 14:38:30") and the clock is more precise than the prose.
 */
export function parseUnlockAt(retryAfter: string | null, message: string, now: number): number | null {
  if (retryAfter) {
    if (/^\d+$/.test(retryAfter.trim())) {
      return now + Number(retryAfter.trim()) * 1000
    }
    const parsed = Date.parse(retryAfter)
    if (Number.isFinite(parsed)) return parsed
  }
  const abs = ABSOLUTE.exec(message)
  if (abs) {
    const [, date, time, sign, offMin] = abs
    const offset = utcOffset(sign, offMin)
    if (offset) {
      const parsed = Date.parse(`${date}T${time}${offset}`)
      if (Number.isFinite(parsed)) return parsed
    }
  }
  const min = MINUTES.exec(message)
  if (min) return now + Number(min[1]) * 60_000
  const sec = SECONDS.exec(message)
  if (sec) return now + Number(sec[1]) * 1000
  return null
}

export function createRateLimitStore(deps: RateLimitStoreDeps = {}): RateLimitStore {
  const injected = deps.readFile !== undefined || deps.writeFile !== undefined || deps.path !== undefined
  const path = deps.path ?? (deps.dir ? join(deps.dir, "codebuddy-quota.json") : configPath())
  const read = deps.readFile ?? ((p: string) => readFileSync(p, "utf8"))
  const write = deps.writeFile ?? ((p: string, s: string) => writeFileSync(p, s, "utf8"))
  const now = deps.now ?? Date.now

  const legacyEntries = (): StoredRateLimitInfo[] => {
    try {
      const parsed = JSON.parse(readFileSync(legacyPath(deps.dir), "utf8")) as { entries?: unknown }
      return filterEntries(parsed.entries) ?? []
    } catch {
      return []
    }
  }

  const load = (): StoredRateLimitInfo[] => {
    try {
      const parsed = JSON.parse(read(path)) as Record<string, unknown>
      // Injected flat `{ entries: [...] }` fixtures keep working; the combined
      // file stores the same shape under `ratelimit.entries`.
      if (injected && Array.isArray(parsed.entries)) return filterEntries(parsed.entries) ?? []
      if ("ratelimit" in parsed) {
        // A malformed ratelimit section is empty, never a cue to revive a stale legacy file.
        const section = parsed.ratelimit as { entries?: unknown } | null | undefined
        return section && typeof section === "object" ? filterEntries(section.entries) ?? [] : []
      }
      if (injected) return []
      return legacyEntries()
    } catch {
      return []
    }
  }

  const save = (entries: StoredRateLimitInfo[]) => {
    try {
      if (injected) {
        write(path, JSON.stringify({ entries }, null, 2))
        return
      }
      const result = updateQuotaSection("ratelimit", () => ({ entries }), {
        configPath: deps.dir ? join(deps.dir, "codebuddy-quota.json") : undefined,
      })
      if (result.ok) removeLegacyFile(legacyPath(deps.dir))
    } catch {
      // A rate-limit notice is best-effort; a failed write must not affect the proxy.
    }
  }

  // A limit belongs to an account, not a site: the same (site, model) can be
  // limited for account A and fine for account B. Key by accountId+model.
  const matches = (e: StoredRateLimitInfo, accountId: string, model: string) =>
    e.accountId === accountId && e.model === model

  return {
    record(site, accountId, model, input) {
      const entries = load().filter((e) => !matches(e, accountId, model))
      entries.push({
        site,
        accountId,
        model,
        message: input.message,
        retryAfter: input.retryAfter,
        at: input.at,
        unlockAt: parseUnlockAt(input.retryAfter, input.message, now()),
      })
      save(entries)
    },
    list(site, accountId) {
      return load()
        .filter((e) => e.accountId === accountId)
        .filter((e) => e.site === site)
        .filter((e) => e.unlockAt === null || e.unlockAt > now())
        .sort((a, b) => (a.unlockAt ?? Infinity) - (b.unlockAt ?? Infinity))
    },
    clear(_site, accountId, model) {
      save(load().filter((e) => !matches(e, accountId, model)))
    },
  }
}
