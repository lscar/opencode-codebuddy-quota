import { apiHeaders } from "./headers"
import type { SiteAuth } from "./login"

/**
 * Check-in lives on the billing meter family, which uses a narrower header set
 * than chat: no IDE/SDK/conversation headers, only the account identity ones.
 * `apiHeaders` is already exactly that subset, so it is reused verbatim.
 */
const CHECKIN_STATUS_PATH = "/v2/billing/meter/checkin-activity-status"
const CHECKIN_CLAIM_PATH = "/v2/billing/meter/daily-checkin"

/** The upstream's own answer to "is there a check-in activity right now". */
const ACTIVITY_NOT_OPEN = 10001

export interface CheckinStatus {
  /** Upstream says the activity is open. False means there is nothing to claim. */
  active: boolean
  checkedInToday: boolean
  /** Credits landed by a claim; always null for a status read. */
  credit: number | null
}

export type ClaimResult =
  | { ok: true; alreadyCheckedIn: boolean; credit: number }
  | { ok: false; unavailable: true }

export interface CheckinCallOptions {
  auth: SiteAuth
  signal?: AbortSignal
  fetchImpl?: typeof fetch
}

/**
 * Enterprise accounts bill through the web host, personal accounts through the
 * gateway endpoint they authenticate against. Only the CN site differs between
 * the two; the intl site serves both from www.codebuddy.ai.
 */
export function billingBase(auth: SiteAuth): string {
  return auth.enterpriseId ? auth.usageHost : auth.endpoint
}

interface Envelope {
  code?: number
  msg?: string
  data?: Record<string, unknown>
}

const num = (v: unknown): number | null => {
  const n = typeof v === "string" ? Number(v) : v
  return typeof n === "number" && Number.isFinite(n) ? n : null
}

async function postBilling(
  path: string,
  opts: CheckinCallOptions,
): Promise<{ status: number; body: Envelope }> {
  const doFetch = opts.fetchImpl ?? fetch
  const response = await doFetch(`${billingBase(opts.auth)}${path}`, {
    method: "POST",
    headers: { ...apiHeaders(opts.auth), "Content-Type": "application/json" },
    body: "{}",
    signal: opts.signal,
  })
  const text = await response.text()
  let body: Envelope = {}
  try {
    body = JSON.parse(text) as Envelope
  } catch {
    // A non-JSON body is reported by the status check below.
  }
  return { status: response.status, body }
}

export async function fetchCheckinStatus(opts: CheckinCallOptions): Promise<CheckinStatus> {
  const { status, body } = await postBilling(CHECKIN_STATUS_PATH, opts)
  if (status < 200 || status >= 300) throw new Error(`upstream HTTP ${status}`)
  if (body.code !== 0) throw new Error(`upstream code ${body.code}: ${body.msg || "unknown"}`)
  const data = body.data ?? {}
  return {
    active: data.active === true,
    checkedInToday: data.today_checked_in === true,
    credit: null,
  }
}

export async function claimCheckin(opts: CheckinCallOptions): Promise<ClaimResult> {
  const { status, body } = await postBilling(CHECKIN_CLAIM_PATH, opts)
  // 10001 is the upstream's "activity not open or expired": a business answer,
  // not a failure, and the one the intl site returns for every call.
  if (body.code === ACTIVITY_NOT_OPEN) return { ok: false, unavailable: true }
  if (status < 200 || status >= 300) throw new Error(`upstream HTTP ${status}`)
  if (body.code !== 0) throw new Error(`upstream code ${body.code}: ${body.msg || "unknown"}`)
  const data = body.data ?? {}
  const credit = num(data.credit) ?? 0
  const checkedIn = data.today_checked_in === true
  if (credit <= 0 && !checkedIn) throw new Error(`upstream code 0: claim not applied`)
  return { ok: true, alreadyCheckedIn: credit <= 0 && checkedIn, credit }
}
