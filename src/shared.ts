/** The two WorkBuddy sites. Pure type shared by server and GUI bundles. */
export type Site = "cn" | "intl"

/** Fixed local proxy port. Provider baseURLs in opencode.jsonc are pinned to it. */
export const PROXY_PORT = 7688

/** Built-in upstream hosts; a cached account may override its own endpoint. */
export const SITE_ENDPOINTS: Record<Site, string> = {
  cn: "https://www.workbuddy.cn",
  intl: "https://www.workbuddy.ai",
}

/** Resolve an account's site from its id prefix. */
export const siteOfAccount = (id: string): Site => (id.startsWith("intl:") ? "intl" : "cn")

/** A brief account identity sent to the GUI. Never carries a token. */
export interface AccountBrief {
  id: string
  label: string
}

/**
 * Per-site availability and account list for the quota dialog. `accounts` and
 * `activeId` are always 0/1 this term; the shape leaves room for future
 * multi-account switching without changing the RPC contract.
 */
export interface SiteInfo {
  site: Site
  available: boolean
  accounts: AccountBrief[]
  activeId: string | null
}

/** A rate-limit notice sent to the GUI: one per (account, model). */
export interface RateLimitInfo {
  site: Site
  /** Account this limit belongs to; kept alongside `site` for the wire contract. */
  accountId: string
  model: string
  message: string
  /** Epoch ms when the limit lifts, or null when unknown (cleared on success). */
  unlockAt: number | null
}

/** The current site's check-in state. `pending` drives the capsule's exclamation flag. */
export interface CheckinState {
  site: Site
  active: boolean
  checkedInToday: boolean
  pending: boolean
  credit: number | null
  fetchedAt: string | null
  stale: boolean
  error: string | null
}

/** The five dialog states collapse onto four wire states; `done` covers claimed and daily-limit. */
export type TravelViewState = "idle" | "traveling" | "arrived" | "done"

/** The cat-travel state shown in the GUI dialog. `active:false` hides the whole row. */
export interface TravelState {
  site: Site
  active: boolean
  state: TravelViewState
  canDepart: boolean
  canClaim: boolean
  rewardCredit: number
  arriveAt: number | null
  fetchedAt: string | null
  stale: boolean
  error: string | null
}
