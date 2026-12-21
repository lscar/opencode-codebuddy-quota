import { describe, expect, it } from "bun:test"
import type { ClaimResult, CheckinStatus } from "../../src/server/checkin"
import type { SiteAuth } from "../../src/server/login"
import type { Site } from "../../src/shared"
import { claimAllAccounts, type AccountRef } from "../../src/server/checkin-all"

const NOW = new Date(2026, 11, 17, 12).getTime() // local 2026-12-17
const DATE = "2026-12-17"

const mkAuth = (id: string, token = "tok"): SiteAuth => ({
  id, accessToken: token, refreshToken: "r", expiresAt: 0, refreshExpiresAt: 0,
  uid: id, enterpriseId: null, realmDomain: "", endpoint: "https://x", usageHost: "https://x",
})

interface HarnessOpts {
  accounts: AccountRef[]
  status?: (auth: SiteAuth) => Promise<CheckinStatus>
  claim?: (auth: SiteAuth) => Promise<ClaimResult>
  isChecked?: (accountId: string, date: string) => boolean
}

function harness(opts: HarnessOpts) {
  const marks: Array<{ id: string; date: string }> = []
  const logs: string[] = []
  const claimed: string[] = []
  const statusSeen: string[] = []
  const statusFn = opts.status ?? (async () => ({ active: true, checkedInToday: false, credit: null }))
  const claimFn = opts.claim ?? (async () => ({ ok: true as const, alreadyCheckedIn: false, credit: 100 }))
  const deps = {
    accounts: () => opts.accounts,
    fresh: async (_site: Site, accountId: string) => mkAuth(accountId, `fresh-${accountId}`),
    status: async (auth: SiteAuth) => { statusSeen.push(auth.id); return statusFn(auth) },
    claim: async (auth: SiteAuth) => { claimed.push(auth.id); return claimFn(auth) },
    isChecked: opts.isChecked ?? (() => false),
    mark: (id: string, date: string) => { marks.push({ id, date }) },
    now: () => NOW,
    log: (m: string) => { logs.push(m) },
    onChange: () => {},
  }
  return { deps, marks, logs, claimed, statusSeen }
}

describe("claimAllAccounts", () => {
  it("claims every active unchecked account across cn and intl", async () => {
    const accounts: AccountRef[] = [
      { site: "cn", auth: mkAuth("cn:A") },
      { site: "cn", auth: mkAuth("cn:B") },
      { site: "intl", auth: mkAuth("intl:C") },
    ]
    const h = harness({ accounts })
    await claimAllAccounts(h.deps)
    expect(h.marks).toEqual([
      { id: "cn:A", date: DATE }, { id: "cn:B", date: DATE }, { id: "intl:C", date: DATE },
    ])
    expect(h.claimed).toEqual(["cn:A", "cn:B", "intl:C"])
  })

  it("skips accounts already recorded today without hitting upstream", async () => {
    const accounts: AccountRef[] = [
      { site: "cn", auth: mkAuth("cn:A") },
      { site: "cn", auth: mkAuth("cn:B") },
    ]
    const h = harness({ accounts, isChecked: (id) => id === "cn:A" })
    await claimAllAccounts(h.deps)
    expect(h.statusSeen).not.toContain("cn:A")
    expect(h.statusSeen).toContain("cn:B")
    expect(h.marks.map((m) => m.id)).toEqual(["cn:B"])
  })

  it("skips inactive accounts and marks upstream-already-checked without claiming", async () => {
    const accounts: AccountRef[] = [
      { site: "cn", auth: mkAuth("cn:A") },
      { site: "cn", auth: mkAuth("cn:B") },
    ]
    const h = harness({
      accounts,
      status: async (auth) => auth.id === "cn:A"
        ? { active: false, checkedInToday: false, credit: null }
        : { active: true, checkedInToday: true, credit: null },
    })
    await claimAllAccounts(h.deps)
    expect(h.claimed).not.toContain("cn:A")
    expect(h.claimed).not.toContain("cn:B")
    expect(h.marks.map((m) => m.id)).toEqual(["cn:B"]) // upstream-already-checked gets recorded
  })

  it("one account throwing does not block the others", async () => {
    const accounts: AccountRef[] = [
      { site: "cn", auth: mkAuth("cn:A") },
      { site: "cn", auth: mkAuth("cn:B") },
      { site: "intl", auth: mkAuth("intl:C") },
    ]
    const h = harness({
      accounts,
      claim: async (auth) => {
        if (auth.id === "cn:A") throw new Error("boom")
        return { ok: true as const, alreadyCheckedIn: false, credit: 100 }
      },
    })
    await claimAllAccounts(h.deps)
    expect(h.marks.map((m) => m.id)).toEqual(["cn:B", "intl:C"])
    expect(h.logs.some((l) => l.includes("签到失败") && l.includes("cn:A"))).toBe(true)
  })

  it("refreshes via fresh(site,id) before status/claim and uses the fresh auth", async () => {
    const accounts: AccountRef[] = [{ site: "cn", auth: mkAuth("cn:A", "stale") }]
    let freshAuth: SiteAuth | null = null
    const deps = {
      accounts: () => accounts,
      fresh: async (site: Site, accountId: string) => {
        expect(site).toBe("cn")
        const a = mkAuth(accountId, "fresh-token")
        freshAuth = a
        return a
      },
      status: async (auth: SiteAuth) => {
        expect(auth.accessToken).toBe("fresh-token")
        return { active: true, checkedInToday: false, credit: null }
      },
      claim: async (auth: SiteAuth) => {
        expect(auth.accessToken).toBe("fresh-token")
        return { ok: true as const, alreadyCheckedIn: false, credit: 100 }
      },
      isChecked: () => false,
      mark: () => {},
      now: () => NOW,
      log: () => {},
    }
    await claimAllAccounts(deps)
    expect(freshAuth).not.toBeNull()
  })
})
