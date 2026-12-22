import { chmodSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { RecordDeps } from "./checkin-record"
import { configPath, updateQuotaSection } from "./config"

/**
 * One travel departure per account per local day. Keyed by account id (`cn:<uid>`)
 * rather than by site: a site can hold several accounts, each with its own daily
 * travel. A string value is the legacy "already departed on this date" mark; an
 * object additionally tracks the trip's state so a claimed trip can skip API
 * queries for the rest of the day. The server remains authoritative on the day a
 * query actually runs; the local `claimed` flag is only a skip marker.
 */
export type TravelState = "traveling" | "departed" | "claimed"
export interface TravelEntry {
  date: string
  state: TravelState
  arriveAt?: number
  recordId?: number
}
export type TravelRecord = Record<string, string | TravelEntry>

/** Combined quota file; the travel record lives in its `travel` section. */
function recordPath(dir?: string): string {
  return dir ? join(dir, "codebuddy-quota.json") : configPath()
}

/** Read via an injected reader when supplied, else the real file. */
function readText(read: ((path: string) => string) | undefined, path: string): string {
  return read ? read(path) : readFileSync(path, "utf8")
}

const STATES: readonly TravelState[] = ["traveling", "departed", "claimed"]

function asEntry(value: unknown): TravelEntry | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null
  const obj = value as Record<string, unknown>
  if (typeof obj.date !== "string" || !STATES.includes(obj.state as TravelState)) return null
  const entry: TravelEntry = { date: obj.date, state: obj.state as TravelState }
  if (typeof obj.arriveAt === "number") entry.arriveAt = obj.arriveAt
  if (typeof obj.recordId === "number") entry.recordId = obj.recordId
  return entry
}

function filterRecord(value: unknown): TravelRecord | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null
  const out: TravelRecord = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry === "string") out[key] = entry
    else {
      const parsed = asEntry(entry)
      if (parsed) out[key] = parsed
    }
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
  // An injected test reader that hands us a flat account→entry object is treated
  // as the section payload; the combined document carries it under `travel`.
  // Only valid record values qualify so a flat settings object is never mistaken
  // for a travel record.
  if (deps.readFile && Object.values(whole).every(
    (value) => typeof value === "string" || asEntry(value) !== null,
  )) {
    return filterRecord(whole) ?? {}
  }
  return {}
}

export function isTravelled(record: TravelRecord, accountId: string, date: string): boolean {
  return record[accountId] === date
}

export function isTravelledToday(record: TravelRecord, accountId: string, date: string): boolean {
  const value = record[accountId]
  if (typeof value === "string") return value === date
  return value !== undefined && value.date === date
}

export function isClaimedToday(record: TravelRecord, accountId: string, date: string): boolean {
  const value = record[accountId]
  return typeof value !== "string" && value !== undefined && value.date === date && value.state === "claimed"
}

/**
 * Write the `travel` section through a temporary file and rename: a crash
 * mid-write leaves the old value intact instead of a truncated JSON file that
 * reads as "nothing done".
 */
function writeRecord(next: TravelRecord, deps: RecordDeps): TravelRecord {
  // Production path: fold the record into the combined file's `travel` section.
  if (!deps.readFile && !deps.writeFile && !deps.path) {
    const combinedPath = deps.dir ? join(deps.dir, "codebuddy-quota.json") : configPath()
    const result = updateQuotaSection("travel", () => next, { configPath: combinedPath })
    if (!result.ok) throw new Error(result.error ?? "could not write travel record")
    return next
  }
  const path = deps.path ?? recordPath(deps.dir)
  if (deps.writeFile) {
    deps.writeFile(path, JSON.stringify(next, null, 2))
    return next
  }
  const tmp = `${path}.tmp`
  writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 })
  writeAtomicMeta(tmp, path)
  return next
}

export function markTravelled(accountId: string, date: string, deps: RecordDeps = {}): TravelRecord {
  // Keep the legacy date string: existing callers/tests rely on this exact shape.
  return writeRecord({ ...readTravelRecord(deps), [accountId]: date }, deps)
}

export function writeTravelEntry(
  accountId: string,
  entry: TravelEntry,
  deps: RecordDeps = {},
): TravelRecord {
  return writeRecord({ ...readTravelRecord(deps), [accountId]: entry }, deps)
}

function optionalInfo(info?: { arriveAt?: number; recordId?: number }): Pick<TravelEntry, "arriveAt" | "recordId"> {
  const out: Pick<TravelEntry, "arriveAt" | "recordId"> = {}
  if (info?.arriveAt !== undefined) out.arriveAt = info.arriveAt
  if (info?.recordId !== undefined) out.recordId = info.recordId
  return out
}

export function markClaimed(
  accountId: string,
  date: string,
  info?: { arriveAt?: number; recordId?: number },
  deps: RecordDeps = {},
): TravelRecord {
  return writeTravelEntry(accountId, { date, state: "claimed", ...optionalInfo(info) }, deps)
}

export function markTraveling(
  accountId: string,
  date: string,
  info?: { arriveAt?: number; recordId?: number },
  deps: RecordDeps = {},
): TravelRecord {
  return writeTravelEntry(accountId, { date, state: "traveling", ...optionalInfo(info) }, deps)
}

function writeAtomicMeta(tmp: string, path: string): void {
  try {
    chmodSync(tmp, 0o600)
  } catch {
    // No POSIX modes on this platform; the rename still applies.
  }
  renameSync(tmp, path)
}
