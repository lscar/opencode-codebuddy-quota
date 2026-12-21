import { describe, expect, it } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createTokenStore, readCache, writeCache, type TokenCache } from "../../src/server/token-store"
import { authFromToken } from "../../src/server/login"

const jwt = (payload: Record<string, unknown>): string => {
  const b64 = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString("base64url")
  return `${b64({ alg: "RS256", typ: "JWT" })}.${b64(payload)}.sig`
}

const cnPersonal = {
  ...authFromToken("cn", {
    accessToken: jwt({ sub: "personal-uid", iss: "https://www.codebuddy.cn/auth/realms/copilot" }),
    refreshToken: "r",
    expiresIn: 3600,
    refreshExpiresIn: 3600,
  }, () => 0),
  expiresAt: Date.now() + 3_600_000,
  refreshExpiresAt: Date.now() + 86_400_000,
}
const cnCompany = {
  ...authFromToken("cn", {
    accessToken: jwt({ sub: "company-uid", enterprise_id: "ent-1", iss: "https://www.codebuddy.cn/auth/realms/copilot" }),
    refreshToken: "r",
    expiresIn: 3600,
    refreshExpiresIn: 3600,
  }, () => 0),
  expiresAt: Date.now() + 3_600_000,
  refreshExpiresAt: Date.now() + 86_400_000,
}

describe("switchAccount through the real cache file", () => {
  it("ensureFresh on a reloaded store uses the account another instance switched to", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codebuddy-quota-switch-"))
    try {
      const file = join(dir, "codebuddy-quota.json")
      const initial: TokenCache = {
        accounts: { cn: [cnCompany, cnPersonal], intl: [] },
        activeId: { cn: cnCompany.id, intl: null },
        selected: "cn",
        aliases: {},
      }
      writeFileSync(file, JSON.stringify({ refresh_minutes: 15, auth: initial }))

      // The live proxy's store keeps reading the real file (no rebind needed).
      const proxy = createTokenStore({
        load: () => readCache(undefined, file),
        readLatest: () => readCache(undefined, file),
        persist: (c: TokenCache, prev: TokenCache) => writeCache(c, undefined, dir, prev),
      })
      expect(proxy.get("cn")?.enterpriseId).toBe("ent-1")

      // Another instance switches to the personal account by writing the file.
      const switched: TokenCache = { ...initial, activeId: { cn: cnPersonal.id, intl: null } }
      writeCache(switched, undefined, dir, initial)

      // ensureFresh re-reads on every call — the live proxy picks up the switch
      // with a fresh token (both tokens are still valid, so no refresh needed).
      const used = await proxy.ensureFresh("cn")
      expect(used.id).toBe(cnPersonal.id)
      expect(used.enterpriseId).toBeNull()
      expect(used.uid).toBe("personal-uid")
      expect(readCache(undefined, file).activeId.cn).toBe(cnPersonal.id)
      // Unrelated settings survived the write.
      expect(JSON.parse(readFileSync(file, "utf8")).refresh_minutes).toBe(15)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
