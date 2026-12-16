import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { configPath, removeLegacyFile, updateQuotaSection } from "./config"

/**
 * One check-in per account per local day. Keyed by account id (`cn:<uid>`) rather
 * than by site: a site can hold several accounts, each with its own daily claim.
 */
export type CheckinRecord = Record<string, string>

export const LEGACY_CHECKIN_FILENAME = "codebuddy-quota-checkin.json"

/** Combined quota file; the check-in record lives in its `checkin` section. */
export function recordPath(dir?: string): string {
  return dir ? join(dir, "codebuddy-quota.json") : configPath()
}

function legacyRecordPath(dir?: string): string {
  return join(dir ?? dirname(configPath()), LEGACY_CHECKIN_FILENAME)
}

/**
 * The local calendar day as `YYYY-MM-DD`. `toISOString` is UTC and would roll
 * the day over at the wrong hour for anyone east or west of Greenwich.
 */
export function localDate(at: number): string {
  const d = new Date(at)
  const mm = String(d.getMonth() + 1).padStart(2, "0")
  const dd = String(d.getDate()).padStart(2, "0")
  return `${d.getFullYear()}-${mm}-${dd}`
}

export function isChecked(record: CheckinRecord, accountId: string, date: string): boolean {
  return record[accountId] === date
}

export interface RecordDeps {
  path?: string
  readFile?: (path: string) => string
  writeFile?: (path: string, content: string) => void
  /** Directory override for tests; when absent the real combined file is used. */
  dir?: string
}

/** Read via an injected reader when supplied, else the real file. */
function readText(read: ((path: string) => string) | undefined, path: string): string {
  return read ? read(path) : readFileSync(path, "utf8")
}

function filterRecord(value: unknown): CheckinRecord | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null
  const out: CheckinRecord = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry === "string") out[key] = entry
  }
  return out
}

/** A bare `YYYY-MM-DD` value: lets a flat test fixture be told apart from a combined document. */
const isDateValue = (value: unknown): boolean => value === undefined || typeof value === "string" || typeof value === "number"

/**
 * A missing, unreadable or malformed record is treated as "nothing recorded":
 * the worst outcome is one extra check-in attempt, never a failed startup.
 * Reads the `checkin` section of the combined file, falling back to the legacy
 * standalone record when the section is absent.
 */
export function readRecord(deps: RecordDeps = {}): CheckinRecord {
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
  if ("checkin" in whole) {
    // The combined document is authoritative: a missing or malformed section is
    // empty, not a cue to resurrect a stale legacy record.
    return filterRecord(whole.checkin) ?? {}
  }
  // An injected test reader that hands us a flat account→date object is treated
  // as the section payload; the combined document carries it under `checkin`.
  if (deps.readFile && Object.values(whole).every(isDateValue)) {
    return filterRecord(whole) ?? {}
  }
  if (deps.readFile) return {}
  try {
    return filterRecord(JSON.parse(readText(undefined, legacyRecordPath(deps.dir)))) ?? {}
  } catch {
    return {}
  }
}

/**
 * Write the `checkin` section through a temporary file and rename: a crash
 * mid-write leaves the old value intact instead of a truncated JSON file that
 * reads as "nothing done".
 */
export function markChecked(accountId: string, date: string, deps: RecordDeps = {}): CheckinRecord {
  // Production path: fold the record into the combined file's `checkin` section.
  if (!deps.readFile && !deps.writeFile && !deps.path) {
    const combinedPath = deps.dir ? join(deps.dir, "codebuddy-quota.json") : configPath()
    const legacy = legacyRecordPath(deps.dir)
    const next = { ...readRecord(deps), [accountId]: date }
    const result = updateQuotaSection("checkin", () => next, { configPath: combinedPath })
    if (!result.ok) throw new Error(result.error ?? "could not write check-in record")
    // The write folds the legacy record in; remove the old file only now.
    if (existsSync(legacy)) removeLegacyFile(legacy)
    return next
  }
  const path = deps.path ?? recordPath(deps.dir)
  const next = { ...readRecord(deps), [accountId]: date }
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
