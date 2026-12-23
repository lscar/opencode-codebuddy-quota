import { billingBase } from "./checkin"
import { apiHeaders } from "./headers"
import type { SiteAuth } from "./login"

/**
 * Cat travel ("成长计划" buddy travel) endpoints live on the billing meter
 * family, so they reuse `billingBase` and the narrow `apiHeaders` subset.
 */
const BUDDY_INFO_PATH = "/activity/growth/buddy/info"
const TRAVEL_STATUS_PATH = "/activity/growth/buddy/travel/status"
const TRAVEL_DEPART_PATH = "/activity/growth/buddy/travel/depart"
const TRAVEL_CLAIM_PATH = "/activity/growth/buddy/travel/claim"

export interface BuddyInfoResult {
  hasBuddy: boolean
  buddyName: string | null
}

export interface TravelStatusInfo {
  state: string
  recordId: number
  dailyLimitReached: boolean
  rewardCredit: number
  departAt: number
  arriveAt: number
  serverNow: number
  durationHours: number
}

export type TravelCallOptions = {
  auth: SiteAuth
  signal?: AbortSignal
  fetchImpl?: typeof fetch
}

interface Envelope {
  code?: unknown
  msg?: unknown
  data?: unknown
}

/**
 * Carries the upstream's HTTP status and business message so callers can tell
 * normal-state rejections ("no unclaimed travel") apart from real failures.
 */
class TravelError extends Error {
  readonly status: number
  readonly code: number | null
  readonly msg: string

  constructor(message: string, status: number, code: number | null, msg: string) {
    super(message)
    this.name = "TravelError"
    this.status = status
    this.code = code
    this.msg = msg
  }
}

const num = (v: unknown): number | null => {
  const n = typeof v === "string" ? Number(v) : v
  return typeof n === "number" && Number.isFinite(n) ? n : null
}

const asRecord = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {}

const asString = (v: unknown): string => (typeof v === "string" ? v : "")

async function call(
  method: "GET" | "POST",
  path: string,
  opts: TravelCallOptions,
  body?: unknown,
): Promise<Record<string, unknown>> {
  const doFetch = opts.fetchImpl ?? fetch
  const response = await doFetch(`${billingBase(opts.auth)}${path}`, {
    method,
    headers: { ...apiHeaders(opts.auth), "Content-Type": "application/json", Accept: "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: opts.signal,
  })
  const text = await response.text()
  let envelope: Envelope = {}
  try {
    envelope = asRecord(JSON.parse(text)) as Envelope
  } catch {
    // A non-JSON body is reported by the status check below.
  }
  const code = num(envelope.code)
  const msg = asString(envelope.msg)
  if (response.status < 200 || response.status >= 300) {
    const suffix = msg ? `: ${msg}` : ""
    throw new TravelError(`upstream HTTP ${response.status}${suffix}`, response.status, code, msg)
  }
  if (code !== 0) {
    throw new TravelError(`upstream code ${code ?? "?"}: ${msg || "unknown"}`, response.status, code, msg)
  }
  return asRecord(envelope.data)
}

export async function getBuddyInfo(opts: TravelCallOptions): Promise<BuddyInfoResult> {
  const data = await call("GET", BUDDY_INFO_PATH, opts)
  const buddy = asRecord(data.buddy)
  // A buddy object without a usable name is treated as no buddy: downstream
  // only uses hasBuddy to gate departure, so an unnamed buddy is not actionable.
  const buddyName = typeof buddy.name === "string" && buddy.name.length > 0 ? buddy.name : null
  if (Object.keys(buddy).length === 0 || buddyName === null) return { hasBuddy: false, buddyName: null }
  return { hasBuddy: true, buddyName }
}

/** Upstream timestamps are epoch seconds; downstream timers and the GUI use epoch ms. */
const epochMs = (v: unknown): number => {
  const seconds = num(v)
  return seconds === null ? 0 : Math.round(seconds * 1000)
}

export async function getTravelStatus(opts: TravelCallOptions): Promise<TravelStatusInfo> {
  const data = await call("GET", TRAVEL_STATUS_PATH, opts)
  return {
    state: String(data.state ?? ""),
    recordId: num(data.record_id) ?? 0,
    dailyLimitReached: data.daily_limit_reached === true,
    rewardCredit: num(data.reward_credit) ?? 0,
    departAt: epochMs(data.depart_at),
    arriveAt: epochMs(data.arrive_at),
    serverNow: epochMs(data.server_now),
    durationHours: num(data.duration_hours) ?? 0,
  }
}

export async function departTravel(opts: TravelCallOptions & { locationId: number }): Promise<void> {
  await call("POST", TRAVEL_DEPART_PATH, opts, { location_id: opts.locationId })
}

export async function claimTravel(opts: TravelCallOptions & { recordId: number }): Promise<{ credit: number }> {
  const data = await call("POST", TRAVEL_CLAIM_PATH, opts, { record_id: opts.recordId })
  return { credit: num(data.reward_credit) ?? 0 }
}

/**
 * 400/403 with these messages are the server's normal "nothing to do" answers
 * (another device already departed/claimed), not failures worth retrying.
 */
export function isTravelBusinessReject(error: unknown): boolean {
  return (
    error instanceof TravelError &&
    (error.status === 400 || error.status === 403) &&
    /no unclaimed travel|location not available|already|insufficient/i.test(error.msg)
  )
}
