import { chmodSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { configDir } from "./config"

/**
 * One check-in per account per local day. Keyed by account id (`cn:<uid>`) rather
 * than by site: a site can hold several accounts, each with its own daily claim.
 */
export type CheckinRecord = Record<string, string>

export const CHECKIN_RECORD_FILENAME = "codebuddy-quota-checkin.json"

export function recordPath(dir?: string): string {
  return join(dir ?? configDir(), CHECKIN_RECORD_FILENAME)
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
}

/** Read via an injected reader when supplied, else the real file. */
function readText(read: ((path: string) => string) | undefined, path: string): string {
  return read ? read(path) : readFileSync(path, "utf8")
}

/**
 * A missing, unreadable or malformed record is treated as "nothing recorded":
 * the worst outcome is one extra check-in attempt, never a failed startup.
 */
export function readRecord(deps: RecordDeps = {}): CheckinRecord {
  const path = deps.path ?? recordPath()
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
  const out: CheckinRecord = {}
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value === "string") out[key] = value
  }
  return out
}

/**
 * Write through a temporary file and rename: a crash mid-write leaves the old
 * record intact instead of a truncated JSON file that reads as "nothing done".
 */
export function markChecked(accountId: string, date: string, deps: RecordDeps = {}): CheckinRecord {
  const path = deps.path ?? recordPath()
  const next = { ...readRecord(deps), [accountId]: date }
  if (deps.writeFile) {
    deps.writeFile(path, JSON.stringify(next, null, 2))
    return next
  }
  const tmp = `${path}.tmp`
  writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 })
  try {
    chmodSync(tmp, 0o600)
  } catch {
    // No POSIX modes on this platform; the rename still applies.
  }
  renameSync(tmp, path)
  return next
}
