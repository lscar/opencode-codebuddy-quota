import { chmodSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { RecordDeps } from "./checkin-record"
import { configPath, updateQuotaSection } from "./config"

/**
 * One travel departure per account per local day. Keyed by account id (`cn:<uid>`)
 * rather than by site: a site can hold several accounts, each with its own daily
 * travel. The mark only prevents a second departure on the same day; claiming an
 * arrived trip is governed by the server's record id, not by this flag.
 */
export type TravelRecord = Record<string, string>

/** Combined quota file; the travel record lives in its `travel` section. */
function recordPath(dir?: string): string {
  return dir ? join(dir, "codebuddy-quota.json") : configPath()
}

/** Read via an injected reader when supplied, else the real file. */
function readText(read: ((path: string) => string) | undefined, path: string): string {
  return read ? read(path) : readFileSync(path, "utf8")
}

function filterRecord(value: unknown): TravelRecord | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null
  const out: TravelRecord = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry === "string") out[key] = entry
  }
  return out
}

/**
 * A missing, unreadable or malformed record is treated as "nothing recorded":
 * the worst outcome is one extra departure attempt, never a failed startup.
 * Reads the `travel` section of the combined file.
 */
export function readTravelRecord(deps: RecordDeps = {}): TravelRecord {
  const path = deps.path ?? recordPath(deps.dir)
  let text: string
  try {
    text = readText(deps.readFile, path)
  } catch {
    return {}
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return {}
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {}
  const whole = parsed as Record<string, unknown>
  if ("travel" in whole) {
    // The combined document is authoritative: a missing or malformed section is empty.
    return filterRecord(whole.travel) ?? {}
  }
  // An injected test reader that hands us a flat account→date object is treated
  // as the section payload; the combined document carries it under `travel`.
  // Only string values qualify so a flat settings object (numbers, booleans)
  // is never mistaken for a record.
  if (deps.readFile && Object.values(whole).every((value) => typeof value === "string")) {
    return filterRecord(whole) ?? {}
  }
  return {}
}

export function isTravelled(record: TravelRecord, accountId: string, date: string): boolean {
  return record[accountId] === date
}

/**
 * Write the `travel` section through a temporary file and rename: a crash
 * mid-write leaves the old value intact instead of a truncated JSON file that
 * reads as "nothing done".
 */
export function markTravelled(accountId: string, date: string, deps: RecordDeps = {}): TravelRecord {
  // Production path: fold the record into the combined file's `travel` section.
  if (!deps.readFile && !deps.writeFile && !deps.path) {
    const combinedPath = deps.dir ? join(deps.dir, "codebuddy-quota.json") : configPath()
    const next = { ...readTravelRecord(deps), [accountId]: date }
    const result = updateQuotaSection("travel", () => next, { configPath: combinedPath })
    if (!result.ok) throw new Error(result.error ?? "could not write travel record")
    return next
  }
  const path = deps.path ?? recordPath(deps.dir)
  const next = { ...readTravelRecord(deps), [accountId]: date }
  if (deps.writeFile) {
    deps.writeFile(path, JSON.stringify(next, null, 2))
    return next
  }
  const tmp = `${path}.tmp`
  writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 })
  writeAtomicMeta(tmp, path)
  return next
}

function writeAtomicMeta(tmp: string, path: string): void {
  try {
    chmodSync(tmp, 0o600)
  } catch {
    // No POSIX modes on this platform; the rename still applies.
  }
  renameSync(tmp, path)
}
