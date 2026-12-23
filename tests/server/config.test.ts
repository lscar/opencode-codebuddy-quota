import { describe, expect, it } from "bun:test"
import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { buildModels } from "../../src/server/model-info"
import type { ModelsDevCatalog } from "../../src/server/pricing"
import { configDir, configPath, DEFAULT_CONFIG, ensureConfigFile, loadConfig, opencodeConfigPath, pluginVersion, QUOTA_STATE_SECTIONS, readQuotaFile, removeLegacyFile, setModelExcluded, setModelMapping, setRefreshMinutes, setSettings, updateQuotaSection } from "../../src/server/config"
import { DEFAULT_PACKAGE_VERSION } from "../../src/server/package-spec"

describe("loadConfig", () => {
  it("returns defaults when the file is missing", () => {
    const c = loadConfig({ readFile: () => { throw new Error("ENOENT") } })
    expect(c).toEqual(DEFAULT_CONFIG)
  })

  it("merges user mappings over defaults without dropping the rest", () => {
    const c = loadConfig({
      readFile: () =>
        JSON.stringify({ models: { "glm-9.9": { provider: "zhipuai", model: "glm-9.9" } } }),
    })
    expect(c.models["glm-9.9"]).toEqual({ provider: "zhipuai", model: "glm-9.9" })
    expect(c.models["glm-5.3-flash"]).toEqual({ provider: "zhipuai", model: "glm-5.3-flash" })
  })

  it("lets a user remap a shipped model", () => {
    const c = loadConfig({
      readFile: () =>
        JSON.stringify({ models: { "deepseek-v4-pro": { provider: "opencode", model: "deepseek-v4-pro" } } }),
    })
    expect(c.models["deepseek-v4-pro"]).toEqual({ provider: "opencode", model: "deepseek-v4-pro" })
  })

  it("falls back to defaults on malformed JSON", () => {
    expect(loadConfig({ readFile: () => "{ not json" })).toEqual(DEFAULT_CONFIG)
  })

  it("drops the whole models field when one entry is malformed", () => {
    const c = loadConfig({
      readFile: () => JSON.stringify({ models: { good: { provider: "a", model: "b" }, bad: "just-a-string" } }),
    })
    expect(c.models).toEqual(DEFAULT_CONFIG.models)
  })

  it("rejects an entry missing provider or model", () => {
    const missingModel = loadConfig({
      readFile: () => JSON.stringify({ models: { x: { provider: "a" } } }),
    })
    expect(missingModel.models).toEqual(DEFAULT_CONFIG.models)
    const emptyProvider = loadConfig({
      readFile: () => JSON.stringify({ models: { x: { provider: "", model: "b" } } }),
    })
    expect(emptyProvider.models).toEqual(DEFAULT_CONFIG.models)
  })

  it("falls back to defaults when excluded_models has the wrong type", () => {
    const c = loadConfig({ readFile: () => JSON.stringify({ excluded_models: "hy3" }) })
    expect(c.excluded_models).toEqual(DEFAULT_CONFIG.excluded_models)
  })

  it("reads refresh_minutes as an integer within 1..30, defaulting to 10 otherwise", () => {
    for (const [value, expected] of [[10, 10], [1, 1], [30, 30]] as const) {
      const c = loadConfig({ readFile: () => JSON.stringify({ refresh_minutes: value }) })
      expect(c.refresh_minutes).toBe(expected)
    }
    for (const bad of [0, 31, -1, 1.5, "10", null]) {
      const c = loadConfig({ readFile: () => JSON.stringify({ refresh_minutes: bad }) })
      expect(c.refresh_minutes).toBe(10)
    }
    expect(loadConfig({ readFile: () => "{}" }).refresh_minutes).toBe(10)
  })

  it("reads model_context_k and model_output_k as numbers", () => {
    const c = loadConfig({
      readFile: () => JSON.stringify({ model_context_k: 1000, model_output_k: 256 }),
    })
    expect(c.model_context_k).toBe(1000)
    expect(c.model_output_k).toBe(256)
  })

  it("falls back to 500/64 for invalid limit values", () => {
    for (const bad of [undefined, 0, -1, 1.5, "500", 20001, null]) {
      const c = loadConfig({
        readFile: () => JSON.stringify({ model_context_k: bad, model_output_k: bad }),
      })
      expect(c.model_context_k).toBe(500)
      expect(c.model_output_k).toBe(64)
    }
    expect(loadConfig({ readFile: () => "{}" }).model_context_k).toBe(500)
    expect(loadConfig({ readFile: () => "{}" }).model_output_k).toBe(64)
  })

  it("validates output against context, clamping the fallback to context when smaller", () => {
    const outputTooBig = loadConfig({
      readFile: () => JSON.stringify({ model_context_k: 1000, model_output_k: 2000 }),
    })
    expect(outputTooBig.model_context_k).toBe(1000)
    expect(outputTooBig.model_output_k).toBe(64)

    const badContext = loadConfig({
      readFile: () => JSON.stringify({ model_context_k: 0, model_output_k: 900 }),
    })
    expect(badContext.model_context_k).toBe(500)
    expect(badContext.model_output_k).toBe(64)

    const smallContext = loadConfig({
      readFile: () => JSON.stringify({ model_context_k: 10, model_output_k: 100 }),
    })
    expect(smallContext.model_context_k).toBe(10)
    expect(smallContext.model_output_k).toBe(10)
  })

  it("accepts the boundary values 1 and 20000", () => {
    const c = loadConfig({
      readFile: () => JSON.stringify({ model_context_k: 20000, model_output_k: 1 }),
    })
    expect(c.model_context_k).toBe(20000)
    expect(c.model_output_k).toBe(1)
  })

  it("reads package_version, falling back to the shipped pin", () => {
    expect(loadConfig({ readFile: () => { throw new Error("ENOENT") } }).package_version).toBe(
      DEFAULT_CONFIG.package_version,
    )
    const c = loadConfig({ readFile: () => JSON.stringify({ package_version: "2.1.7" }) })
    expect(c.package_version).toBe("2.1.7")
  })

  it("ignores anything that is not a plain version", () => {
    const file = '{\n  "providers": {}\n}'
    for (const bad of ["", "   ", 42, null, "2.0", "v2.1.7", "@ai-sdk/openai-compatible", file]) {
      const c = loadConfig({ readFile: () => JSON.stringify({ package_version: bad }) })
      expect(c.package_version).toBe(DEFAULT_CONFIG.package_version)
    }
  })

  it("replaces excluded_models wholesale rather than concatenating", () => {
    const c = loadConfig({ readFile: () => JSON.stringify({ excluded_models: ["hy3"] }) })
    expect(c.excluded_models).toEqual(["hy3"])
  })

  it("reads overwrite_config only as a boolean", () => {
    expect(loadConfig({ readFile: () => JSON.stringify({ overwrite_config: true }) }).overwrite_config).toBe(true)
    for (const bad of ["true", 1, null, {}]) {
      expect(loadConfig({ readFile: () => JSON.stringify({ overwrite_config: bad }) }).overwrite_config).toBe(false)
    }
  })

  it("maps every resolvable intl cli id (4 routing aliases intentionally absent)", () => {
    // 26 cli ids − 4 virtual aliases = 22 resolvable; hy3 is globally excluded,
    // leaving 21 offered. Assert the exact mapping id set so a future omission
    // (e.g. dropping gpt-5.4) fails here instead of silently shrinking the picker.
    const intlIds = [
      "hy4-preview", "hy3", "deepseek-v4.1-flash", "deepseek-v4.1-flash-sg",
      "gpt-6-astra", "gpt-6.1-sol", "gpt-6-sol", "gpt-6-luna", "gpt-5.6-sol",
      "gpt-5.6-terra", "gpt-5.6-luna", "gpt-5.5", "gpt-5.4", "grok-4.7",
      "gemini-3.8-flash", "glm-5.3-flash", "glm-5.3", "glm-5.2",
      "minimax-m3.1-flash", "kimi-k3.1-pro", "kimi-k3.1-pro-highspeed", "kimi-k3",
    ]
    for (const id of intlIds) expect(DEFAULT_CONFIG.models[id]).toBeDefined()
    expect(intlIds).toHaveLength(22)
    expect(intlIds.filter((id) => !DEFAULT_CONFIG.excluded_models.includes(id))).toHaveLength(21)
    // Virtual routing aliases must stay unmapped.
    for (const alias of ["default-model", "fast-model", "balanced-model", "primary-model"]) {
      expect(DEFAULT_CONFIG.models[alias]).toBeUndefined()
    }
  })

  it("builds 21 priced models from the 26-id intl cli whitelist (end-to-end)", () => {
    const cliIds = [
      "default-model", "fast-model", "balanced-model", "primary-model", // 4 routing aliases
      "hy4-preview", "hy3", "deepseek-v4.1-flash", "deepseek-v4.1-flash-sg",
      "gpt-6-astra", "gpt-6.1-sol", "gpt-6-sol", "gpt-6-luna", "gpt-5.6-sol",
      "gpt-5.6-terra", "gpt-5.6-luna", "gpt-5.5", "gpt-5.4", "grok-4.7",
      "gemini-3.8-flash", "glm-5.3-flash", "glm-5.3", "glm-5.2",
      "minimax-m3.1-flash", "kimi-k3.1-pro", "kimi-k3.1-pro-highspeed", "kimi-k3",
    ]
    expect(cliIds).toHaveLength(26)
    const catalog = cliIds
      .map((id) => DEFAULT_CONFIG.models[id])
      .filter((m): m is { provider: string; model: string } => !!m)
      .reduce<ModelsDevCatalog>((acc, m) => {
        acc[m.provider] ??= { models: {} }
        ;(acc[m.provider]!.models ??= {})[m.model] = {
          cost: { text: { input: { price: 1 }, output: { price: 2 } } },
        } as never
        return acc
      }, {} as ModelsDevCatalog)

    const built = buildModels({
      catalog: cliIds.map((id) => ({
        id, name: id, credits: 0.1, imageInput: false,
        efforts: [], defaultEffort: null,
        maxInputTokens: 1000,
      })) as never,
      config: DEFAULT_CONFIG,
      modelsDev: catalog,
      log: () => {},
    })

    // Every non-excluded id is offered; unmapped ones are starred and unpriced.
    const offered = new Set(built.map((m) => m.id))
    for (const id of cliIds) {
      expect(offered.has(id)).toBe(!DEFAULT_CONFIG.excluded_models.includes(id))
    }
    const mapped = built.filter((m) => Object.hasOwn(DEFAULT_CONFIG.models, m.id))
    expect(mapped).toHaveLength(21)
    expect(mapped.every((m) => m.cost.length > 0)).toBe(true)
    for (const m of built) {
      const isMapped = Object.hasOwn(DEFAULT_CONFIG.models, m.id)
      expect(m.name.endsWith("*")).toBe(!isMapped)
      if (!isMapped) expect(m.cost).toEqual([])
    }
  })

  it("ships a mapping that points every default model at its vendor", () => {
    expect(DEFAULT_CONFIG.models["deepseek-v4-pro"]).toEqual({ provider: "deepseek", model: "deepseek-v4-pro" })
    expect(DEFAULT_CONFIG.models["deepseek-v4.1-flash"]).toEqual({
      provider: "deepseek",
      model: "deepseek-v4-flash",
    })
    expect(DEFAULT_CONFIG.models["minimax-m3.1-flash"]).toEqual({
      provider: "minimax-cn",
      model: "MiniMax-M3.1-Flash",
    })
    expect(DEFAULT_CONFIG.models.hy4std).toEqual({ provider: "tencent-tokenhub", model: "hy4" })
    // Two Hy4 flash ids: a free one the server bills at x0.00 and a paid one.
    expect(DEFAULT_CONFIG.models["hy4flash-free"]).toEqual({ provider: "tencent-tokenhub", model: "hy4-flash" })
    expect(DEFAULT_CONFIG.models.hy4flash).toEqual({ provider: "tencent-tokenhub", model: "hy4-flash" })
    // Mapped so the mapping stays complete, held back by excluded_models.
    expect(DEFAULT_CONFIG.models.hy3).toBeDefined()
    // Space-Bunny is the same model as minimax-m3.1-flash under another id.
    expect(DEFAULT_CONFIG.models["space-bunny"]).toEqual(DEFAULT_CONFIG.models["minimax-m3.1-flash"])
    expect(DEFAULT_CONFIG.excluded_models).toEqual(["space-bunny", "hy3", "hy3-x", "auto", "max-model"])
  })

  it("ships international-site model mappings", () => {
    // Representative intl cli-whitelist models must have a vendor mapping.
    for (const id of ["gpt-6-astra", "gpt-6.1-sol", "grok-4.7", "gemini-3.8-flash"]) {
      expect(DEFAULT_CONFIG.models[id]).toBeDefined()
      expect(DEFAULT_CONFIG.models[id].provider).toBeTruthy()
      expect(DEFAULT_CONFIG.models[id].model).toBeTruthy()
    }
  })

  it("points vendor models at their official provider, not a reseller", () => {
    // Reseller entries carry distorted prices (e.g. kimi-k3 at 0.6 instead of 3).
    for (const [id, provider, model] of [
      ["grok-4.7", "xai", "grok-4.7"],
      ["glm-5.3", "zhipuai", "glm-5.3"],
      ["kimi-k3", "moonshotai", "kimi-k3"],
      ["kimi-k3.1-pro", "moonshotai", "kimi-k3.1-pro"],
    ]) {
      expect(DEFAULT_CONFIG.models[id]).toEqual({ provider, model })
    }
  })

  it("maps glm-5.4 through the official zhipuai provider", () => {
    expect(DEFAULT_CONFIG.models["glm-5.4"]).toEqual({
      provider: "zhipuai",
      model: "glm-5.4",
    })
  })

  it("maps the remaining GPT ids to openai with exact ids", () => {
    // models.dev carries all these ids under openai; use the official vendor.
    for (const id of [
      "gpt-6-sol", "gpt-6-luna", "gpt-5.6-sol", "gpt-5.6-terra",
      "gpt-6.1-sol", "gpt-6-astra", "gpt-5.6-luna",
    ]) {
      expect(DEFAULT_CONFIG.models[id].provider).toBe("openai")
      expect(DEFAULT_CONFIG.models[id].model).toBe(id)
    }
  })

  it("maps step-5 to stepfun's own entry", () => {
    expect(DEFAULT_CONFIG.models["step-5"]).toEqual({ provider: "stepfun", model: "step-5" })
  })

  it("uses moonshotai for all kimi models", () => {
    expect(DEFAULT_CONFIG.models["kimi-k3.1-pro"]).toEqual({ provider: "moonshotai", model: "kimi-k3.1-pro" })
    expect(DEFAULT_CONFIG.models["kimi-k3"]).toEqual({ provider: "moonshotai", model: "kimi-k3" })
    expect(DEFAULT_CONFIG.models["kimi-k3.1-pro-highspeed"]).toEqual({
      provider: "moonshotai", model: "kimi-k3.1-pro-highspeed",
    })
  })

  it("keeps config.default.json in sync with the runtime constant", () => {
    const raw = readFileSync(join(import.meta.dir, "..", "..", "config.default.json"), "utf8")
    expect(JSON.parse(raw)).toEqual(DEFAULT_CONFIG)
  })

  it("keeps the fallback version equal to the provider's shipped pin", () => {
    expect(DEFAULT_CONFIG.package_version).toBe(DEFAULT_PACKAGE_VERSION)
  })
})

describe("configDir", () => {
  it("defaults to ~/.config/opencode", () => {
    expect(configDir({}, "/home/u")).toBe(join("/home/u", ".config", "opencode"))
  })

  it("honours XDG_CONFIG_HOME", () => {
    expect(configDir({ XDG_CONFIG_HOME: "/xdg" }, "/home/u")).toBe(join("/xdg", "opencode"))
  })

  it("puts the plugin config beside it", () => {
    expect(configPath("/home/u")).toBe(join(configDir(undefined, "/home/u"), "codebuddy-quota.json"))
  })
})

describe("combined quota file helpers", () => {
  it("writes one section while preserving settings and other sections", () => {
    const initial = JSON.stringify({
      models: { m: { provider: "p", model: "m" } },
      excluded_models: ["hy3"],
      auth: { accounts: { cn: [], intl: [] } },
      checkin: { "cn:u1": "2026-12-07" },
    })
    let text = initial
    const deps = {
      configPath: "/cfg/codebuddy-quota.json",
      readFile: () => text,
      writeFile: (_p: string, c: string) => { text = c },
      mkdir: () => {},
    }
    const r = updateQuotaSection("ratelimit", () => ({ entries: [{ site: "cn", model: "m" }] }), deps)
    expect(r.ok).toBe(true)
    const parsed = JSON.parse(text)
    expect(parsed.models).toEqual({ m: { provider: "p", model: "m" } })
    expect(parsed.excluded_models).toEqual(["hy3"])
    expect(parsed.auth).toEqual({ accounts: { cn: [], intl: [] } })
    expect(parsed.checkin).toEqual({ "cn:u1": "2026-12-07" })
    expect(parsed.ratelimit).toEqual({ entries: [{ site: "cn", model: "m" }] })
  })

  it("refuses to overwrite a malformed combined file", () => {
    let wrote = false
    const r = updateQuotaSection("auth", () => ({}), {
      configPath: "/cfg/codebuddy-quota.json",
      readFile: () => "{ not json",
      writeFile: () => { wrote = true },
    })
    expect(r.ok).toBe(false)
    expect(wrote).toBe(false)
  })

  it("starts from an empty object when the file does not exist", () => {
    let text = ""
    const r = updateQuotaSection("checkin", (current) => ({ ...(current as object), "cn:u1": "2026-12-07" }), {
      configPath: "/cfg/codebuddy-quota.json",
      readFile: () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }) },
      exists: () => false,
      writeFile: (_p: string, c: string) => { text = c },
      mkdir: () => {},
    })
    expect(r.ok).toBe(true)
    expect(JSON.parse(text)).toEqual({ checkin: { "cn:u1": "2026-12-07" } })
  })

  it("reads the combined file and returns null on malformed JSON", () => {
    expect(readQuotaFile("/cfg/x.json", () => '{"a":1}')).toEqual({ a: 1 })
    expect(readQuotaFile("/cfg/x.json", () => "{ bad")).toBe(null)
  })

  it("writes the combined file atomically via a temp file and chmods to 0600", () => {
    const dir = mkdtempSync(join(tmpdir(), "codebuddy-quota-atomic-"))
    try {
      const file = join(dir, "codebuddy-quota.json")
      writeFileSync(file, JSON.stringify({ refresh_minutes: 15, auth: { accounts: { cn: [], intl: [] } } }))
      const renames: Array<[string, string]> = []
      const chmods: Array<[string, number]> = []
      const r = updateQuotaSection("checkin", () => ({ "cn:u1": "2026-12-07" }), {
        configPath: file,
        rename: (from, to) => { renames.push([from, to]); renameSync(from, to) },
        chmod: (p, mode) => { chmods.push([p, mode]) },
      })
      expect(r.ok).toBe(true)
      expect(renames).toHaveLength(1)
      expect(renames[0]![1]).toBe(file)
      expect(renames[0]![0]).not.toBe(file)
      expect(chmods.some(([p, m]) => p === file && m === 0o600)).toBe(true)
      const parsed = JSON.parse(readFileSync(file, "utf8"))
      expect(parsed.refresh_minutes).toBe(15)
      expect(parsed.checkin).toEqual({ "cn:u1": "2026-12-07" })
      expect(readdirSync(dir).filter((n) => n.includes(".tmp-"))).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("removes a legacy file without throwing when it is missing", () => {
    expect(() => removeLegacyFile("/definitely/missing/file.json")).not.toThrow()
  })
})

describe("ensureConfigFile", () => {
  const path = "/cfg/codebuddy-quota.json"

  it("writes the defaults beside opencode.json(c) when the file is missing", () => {
    const writes = new Map<string, string>()
    const mkdirs: string[] = []
    const result = ensureConfigFile({
      configPath: path,
      exists: () => false,
      mkdir: (dir) => { mkdirs.push(dir) },
      writeFile: (p, content) => { writes.set(p, content) },
    })
    expect(result).toEqual({ path, created: true, upgraded: false })
    expect(mkdirs).toEqual(["/cfg"])
    const written = JSON.parse(writes.get(path)!)
    expect(written.plugin_version).toBe(pluginVersion())
    const { plugin_version: _marker, ...defaults } = written
    expect(defaults).toEqual({
      ...DEFAULT_CONFIG,
      ...Object.fromEntries(QUOTA_STATE_SECTIONS.map((s) => [s, expect.anything()])),
    })
    expect(written.overwrite_config).toBe(false)
    expect(written.checkin).toEqual({})
    expect(written.travel).toEqual({})
    expect(written.ratelimit).toEqual({ entries: [] })
  })

  it("never overwrites a file that has not opted in", () => {
    let wrote = false
    const result = ensureConfigFile({
      configPath: path,
      exists: () => true,
      readFile: () => JSON.stringify({ models: { "glm-9.9": { provider: "zhipuai", model: "glm-9.9" } } }),
      mkdir: () => {},
      writeFile: () => { wrote = true },
    })
    expect(result).toEqual({ path, created: false, upgraded: false })
    expect(wrote).toBe(false)
  })

  it("rewrites an opted-in file whose plugin version is behind, keeping the opt-in", () => {
    const writes: string[] = []
    const backups: string[] = []
    const result = ensureConfigFile({
      configPath: path,
      exists: () => true,
      readFile: () => JSON.stringify({ overwrite_config: true, plugin_version: "0.0.1", models: {} }),
      backup: (_p, old) => { backups.push(old) },
      writeFile: (_p, content) => { writes.push(content) },
    })
    expect(result).toEqual({ path, created: false, upgraded: true })
    expect(backups).toHaveLength(1)
    const written = JSON.parse(writes[0])
    expect(written.plugin_version).toBe(pluginVersion())
    const { plugin_version: _marker, auth, checkin, travel, ratelimit, ...defaults } = written
    expect(defaults).toEqual({ ...DEFAULT_CONFIG, overwrite_config: true })
    expect(auth).toBeDefined()
    expect(checkin).toBeDefined()
    expect(travel).toBeDefined()
    expect(ratelimit).toBeDefined()
  })

  it("keeps existing auth/checkin/ratelimit state when rewriting opted-in defaults", () => {
    let written = ""
    const auth = { accounts: { cn: [{ id: "cn:u1" }], intl: [] }, activeId: { cn: "cn:u1", intl: null }, selected: "cn" }
    ensureConfigFile({
      configPath: path,
      exists: () => true,
      readFile: () => JSON.stringify({
        overwrite_config: true,
        plugin_version: "0.0.1",
        auth,
        checkin: { "cn:u1": "2026-12-07" },
        ratelimit: { entries: [{ site: "cn", model: "m" }] },
      }),
      backup: () => {},
      writeFile: (_p, content) => { written = content },
    })
    const parsed = JSON.parse(written)
    expect(parsed.auth).toEqual(auth)
    expect(parsed.checkin).toEqual({ "cn:u1": "2026-12-07" })
    expect(parsed.ratelimit).toEqual({ entries: [{ site: "cn", model: "m" }] })
  })

  it("leaves an opted-in file alone when its plugin version is current or newer", () => {
    for (const version of [pluginVersion(), "99.0.0"]) {
      let wrote = false
      const result = ensureConfigFile({
        configPath: path,
        exists: () => true,
        readFile: () => JSON.stringify({ overwrite_config: true, plugin_version: version }),
        backup: () => {},
        writeFile: () => { wrote = true },
      })
      expect(result).toEqual({ path, created: false, upgraded: false })
      expect(wrote).toBe(false)
    }
  })

  it("compares only numeric version segments, ignoring pre-release and build metadata", () => {
    const current = pluginVersion() // 0.1.3 at the time of writing
    const expectUpgrade = (candidate: string) => {
      let wrote = false
      ensureConfigFile({
        configPath: path,
        exists: () => true,
        readFile: () => JSON.stringify({ overwrite_config: true, plugin_version: candidate }),
        backup: () => {},
        writeFile: () => { wrote = true },
      })
      return wrote
    }
    // Numeric order, including two-digit patch segments.
    expect(expectUpgrade("0.1.2")).toBe(true)
    expect(expectUpgrade(current)).toBe(false)
    expect(expectUpgrade("9.9.9")).toBe(false)
    // Pre-release/build metadata is ignored: an rc equals its final.
    expect(expectUpgrade(`${current}-rc.1`)).toBe(false)
    expect(expectUpgrade(`${current}+build.1`)).toBe(false)
    const [major, minor, patch] = current.split(".").map(Number)
    expect(expectUpgrade(`${major}.${minor}.${patch - 1}-rc.1`)).toBe(true)
  })

  it("treats a missing or malformed plugin version as behind for an opted-in file", () => {
    for (const version of [undefined, "abc", 2]) {
      let wrote = false
      const result = ensureConfigFile({
        configPath: path,
        exists: () => true,
        readFile: () => JSON.stringify({ overwrite_config: true, plugin_version: version }),
        backup: () => {},
        writeFile: () => { wrote = true },
      })
      expect(result).toEqual({ path, created: false, upgraded: true })
      expect(wrote).toBe(true)
    }
  })

  it("leaves an unparseable file untouched", () => {
    let wrote = false
    const result = ensureConfigFile({
      configPath: path,
      exists: () => true,
      readFile: () => "{ not json",
      writeFile: () => { wrote = true },
    })
    expect(result).toEqual({ path, created: false, upgraded: false })
    expect(wrote).toBe(false)
  })

  it("defaults to the opencode config directory", () => {
    expect(ensureConfigFile({ exists: () => true, readFile: () => "{}" }).path).toBe(configPath())
  })
})

describe("opencodeConfigPath", () => {
  const existsIn = (...present: string[]) => (path: string) =>
    present.some((name) => path.endsWith(name))

  // OpenCode reads opencode.jsonc or opencode.json, whichever exists. Aiming at
  // a fixed .jsonc would leave the .json user with a silently empty import.
  it("finds opencode.json when that is the file the user has", () => {
    expect(opencodeConfigPath("/cfg", existsIn("opencode.json"))).toBe(join("/cfg", "opencode.json"))
  })

  it("prefers opencode.jsonc when both exist", () => {
    const path = opencodeConfigPath("/cfg", existsIn("opencode.jsonc", "opencode.json"))
    expect(path).toBe(join("/cfg", "opencode.jsonc"))
  })

  it("falls back to opencode.jsonc when neither exists", () => {
    expect(opencodeConfigPath("/cfg", () => false)).toBe(join("/cfg", "opencode.jsonc"))
  })
})

describe("setRefreshMinutes", () => {
  const mk = (initial: string | null) => {
    let file = initial
    const writes: string[] = []
    const mkdirs: string[] = []
    const deps = {
      configPath: "/cfg/codebuddy-quota.json",
      readFile: () => {
        if (file === null) throw new Error("ENOENT")
        return file
      },
      writeFile: (_p: string, s: string) => { writes.push(s); file = s },
      mkdir: (d: string) => { mkdirs.push(d) },
    }
    return { deps, writes, mkdirs, read: () => file }
  }

  it("writes a valid value and preserves every other field", () => {
    const existing = JSON.stringify({
      ...DEFAULT_CONFIG,
      refresh_minutes: 10,
      excluded_models: ["hy3"],
      models: { "glm-5.3": { provider: "zhipuai", model: "glm-5.3" } },
    })
    const { deps, read } = mk(existing)
    const r = setRefreshMinutes(deps, 15)
    expect(r.ok).toBe(true)
    const parsed = JSON.parse(read()!)
    expect(parsed.refresh_minutes).toBe(15)
    expect(parsed.excluded_models).toEqual(["hy3"])
    expect(parsed.models).toEqual({ "glm-5.3": { provider: "zhipuai", model: "glm-5.3" } })
  })

  it("rejects out-of-range or non-integer values without writing", () => {
    for (const bad of [0, 31, 1.5, NaN]) {
      const { deps, writes } = mk("{}")
      const r = setRefreshMinutes(deps, bad)
      expect(r.ok).toBe(false)
      expect(writes.length).toBe(0)
    }
  })

  it("refuses to overwrite an unparseable file", () => {
    const { deps, writes } = mk("{ bad")
    const r = setRefreshMinutes(deps, 15)
    expect(r.ok).toBe(false)
    expect(r.error).toContain("valid JSON")
    expect(writes.length).toBe(0)
  })

  it("creates the file from defaults (with plugin_version) and mkdirs when missing", () => {
    const { deps, mkdirs, read } = mk(null)
    const r = setRefreshMinutes(deps, 20)
    expect(r.ok).toBe(true)
    expect(mkdirs.length).toBe(1)
    const parsed = JSON.parse(read()!)
    expect(parsed.refresh_minutes).toBe(20)
    expect(parsed.plugin_version).toBe(pluginVersion())
  })

  it("does not overwrite a file that exists but cannot be read", () => {
    let written = false
    const deps = {
      configPath: "/cfg/x.json",
      readFile: () => { throw new Error("EACCES") },
      exists: () => true,
      writeFile: () => { written = true },
      mkdir: () => {},
    }
    const r = setRefreshMinutes(deps, 15)
    expect(r.ok).toBe(false)
    expect(r.error).toContain("cannot read")
    expect(written).toBe(false)
  })

  it("returns a failure result (not a throw) when the write fails", () => {
    const deps = {
      configPath: "/cfg/x.json",
      readFile: () => "{}",
      writeFile: () => { throw new Error("disk full") },
      mkdir: () => {},
    }
    const r = setRefreshMinutes(deps, 15)
    expect(r.ok).toBe(false)
    expect(r.error).toBeTruthy()
  })
})

describe("setModelMapping", () => {
  const mk = (initial: string) => {
    let file = initial
    const deps = {
      configPath: "/cfg/codebuddy-quota.json",
      readFile: () => file,
      writeFile: (_p: string, s: string) => { file = s },
      mkdir: () => {},
    }
    return { deps, read: () => file }
  }

  it("adds a mapping without touching other models", () => {
    const existing = JSON.stringify({ ...DEFAULT_CONFIG, models: { "glm-5.3": { provider: "zhipuai", model: "glm-5.3" } } })
    const { deps, read } = mk(existing)
    const r = setModelMapping(deps, "brand-new", { provider: "deepseek", model: "deepseek-v4" })
    expect(r.ok).toBe(true)
    const parsed = JSON.parse(read()!)
    expect(parsed.models["brand-new"]).toEqual({ provider: "deepseek", model: "deepseek-v4" })
    expect(parsed.models["glm-5.3"]).toEqual({ provider: "zhipuai", model: "glm-5.3" })
  })

  it("overwrites an existing mapping for the same id", () => {
    const existing = JSON.stringify({ ...DEFAULT_CONFIG, models: { m: { provider: "a", model: "b" } } })
    const { deps, read } = mk(existing)
    setModelMapping(deps, "m", { provider: "c", model: "d" })
    expect(JSON.parse(read()!).models.m).toEqual({ provider: "c", model: "d" })
  })

  it("rejects an empty provider or model without writing", () => {
    const { deps, read } = mk("{}")
    expect(setModelMapping(deps, "m", { provider: "", model: "d" }).ok).toBe(false)
    expect(setModelMapping(deps, "m", { provider: "c", model: "" }).ok).toBe(false)
    expect(read()).toBe("{}")
  })

  it("writes models sorted by id, one mapping per line, compact", () => {
    const existing = JSON.stringify({
      ...DEFAULT_CONFIG,
      models: {
        zeta: { provider: "z", model: "z" },
        alpha: { provider: "a", model: "a" },
        mike: { provider: "m", model: "m" },
      },
    })
    const { deps, read } = mk(existing)
    expect(setModelMapping(deps, "beta", { provider: "b", model: "b" }).ok).toBe(true)
    const text = read()!
    // Order: id ascending, case-insensitive tie.
    const order = [...text.matchAll(/^ {4}"([^"]+)": \{/gm)].map((m) => m[1])
    expect(order).toEqual(["alpha", "beta", "mike", "zeta"])
    // Each mapping lives on exactly one compact line.
    expect(text).toContain(`"alpha": {"provider":"a","model":"a"}`)
    expect(text).toContain(`"beta": {"provider":"b","model":"b"}`)
    // Non-models fields keep the normal 2-space layout.
    expect(text).toContain(`"refresh_minutes": ${DEFAULT_CONFIG.refresh_minutes}`)
    expect(JSON.parse(text).models.beta).toEqual({ provider: "b", model: "b" })
  })
})

describe("settings writes: excluded_models and overwrite_config", () => {
  const mk = (initial: string) => {
    let file = initial
    const writes: string[] = []
    const deps = {
      configPath: "/cfg/codebuddy-quota.json",
      readFile: () => file,
      writeFile: (_p: string, s: string) => { writes.push(s); file = s },
      mkdir: () => {},
    }
    return { deps, writes, read: () => file }
  }

  it("setModelExcluded adds an id and dedupes repeats", () => {
    const { deps, read } = mk(JSON.stringify({ ...DEFAULT_CONFIG, excluded_models: ["hy3"] }))
    expect(setModelExcluded(deps, "gpt-5.4", true).ok).toBe(true)
    expect(JSON.parse(read()!).excluded_models).toEqual(["hy3", "gpt-5.4"])
    expect(setModelExcluded(deps, "gpt-5.4", true).ok).toBe(true)
    expect(JSON.parse(read()!).excluded_models.filter((x: string) => x === "gpt-5.4").length).toBe(1)
  })

  it("setModelExcluded false removes the id and preserves other fields", () => {
    const { deps, read } = mk(JSON.stringify({ ...DEFAULT_CONFIG, excluded_models: ["hy3", "gpt-5.4"] }))
    expect(setModelExcluded(deps, "gpt-5.4", false).ok).toBe(true)
    const parsed = JSON.parse(read()!)
    expect(parsed.excluded_models).toEqual(["hy3"])
    expect(parsed.refresh_minutes).toBe(DEFAULT_CONFIG.refresh_minutes)
  })

  it("setModelExcluded rejects an empty id without writing", () => {
    const { deps, read } = mk(JSON.stringify(DEFAULT_CONFIG))
    expect(setModelExcluded(deps, "", true).ok).toBe(false)
    expect(read()).toBe(JSON.stringify(DEFAULT_CONFIG))
  })

  it("setModelExcluded tolerates a corrupted non-array excluded_models", () => {
    // A hand-edited file may carry null here; the write must not throw and
    // falls back to the shipped exclusions before adding the new id.
    const { deps, read } = mk(JSON.stringify({ ...DEFAULT_CONFIG, excluded_models: null }))
    const r = setModelExcluded(deps, "gpt-5.4", true)
    expect(r.ok).toBe(true)
    expect(JSON.parse(read()!).excluded_models).toEqual([...DEFAULT_CONFIG.excluded_models, "gpt-5.4"])
  })

  it("setSettings writes both fields in one pass and rejects a bad interval", () => {
    const { deps, read } = mk(JSON.stringify(DEFAULT_CONFIG))
    expect(setSettings(deps, 20, true, true).ok).toBe(true)
    const parsed = JSON.parse(read()!)
    expect(parsed.refresh_minutes).toBe(20)
    expect(parsed.overwrite_config).toBe(true)
    expect(setSettings(deps, 99, false, true).ok).toBe(false)
    // The rejected call must not have changed the file.
    expect(JSON.parse(read()!).refresh_minutes).toBe(20)
  })

  it("setSettings persists auto_activities and loadConfig reads it back", () => {
    const { deps, read } = mk(JSON.stringify(DEFAULT_CONFIG))
    expect(setSettings(deps, 10, false, false).ok).toBe(true)
    expect(JSON.parse(read()!).auto_activities).toBe(false)
    expect(loadConfig({ configPath: "x.json", readFile: read }).auto_activities).toBe(false)
  })

  it("setSettings persists model limits and loadConfig reads them back", () => {
    const { deps, read } = mk(JSON.stringify(DEFAULT_CONFIG))
    expect(setSettings(deps, 10, false, true, 300, 32).ok).toBe(true)
    const parsed = JSON.parse(read()!)
    expect(parsed.model_context_k).toBe(300)
    expect(parsed.model_output_k).toBe(32)
    const loaded = loadConfig({ configPath: "x.json", readFile: read })
    expect(loaded.model_context_k).toBe(300)
    expect(loaded.model_output_k).toBe(32)
  })

  it("setSettings with omitted limits preserves existing model limits on disk", () => {
    const { deps, read } = mk(JSON.stringify({ ...DEFAULT_CONFIG, model_context_k: 800, model_output_k: 128 }))
    expect(setSettings(deps, 15, false, false).ok).toBe(true)
    const parsed = JSON.parse(read()!)
    expect(parsed.model_context_k).toBe(800)
    expect(parsed.model_output_k).toBe(128)
    expect(parsed.refresh_minutes).toBe(15)
  })

  it("setSettings rejects invalid limits without writing", () => {
    for (const [contextK, outputK] of [
      [0, 64], [-1, 64], [1.5, 64], [20001, 64], [500, 0], [500, 20001], [100, 101], [NaN, 64],
    ]) {
      const { deps, writes, read } = mk(JSON.stringify(DEFAULT_CONFIG))
      const r = setSettings(deps, 10, false, true, contextK, outputK)
      expect(r.ok).toBe(false)
      expect(writes.length).toBe(0)
      expect(read()).toBe(JSON.stringify(DEFAULT_CONFIG))
    }
  })
})

describe("model limits defaults", () => {
  it("ships 500/64 as k defaults in both the constant and config.default.json", () => {
    expect(DEFAULT_CONFIG.model_context_k).toBe(500)
    expect(DEFAULT_CONFIG.model_output_k).toBe(64)
    const raw = readFileSync(join(import.meta.dir, "..", "..", "config.default.json"), "utf8")
    expect(JSON.parse(raw)).toEqual(DEFAULT_CONFIG)
  })
})

describe("auto_activities", () => {
  const mk = (initial: string) => {
    let file = initial
    const deps = {
      configPath: "/cfg/codebuddy-quota.json",
      readFile: () => file,
      writeFile: (_p: string, s: string) => { file = s },
      mkdir: () => {},
    }
    return { deps, read: () => file }
  }

  it("defaults to true and syncs with config.default.json", () => {
    expect(DEFAULT_CONFIG.auto_activities).toBe(true)
  })

  it("a malformed value keeps the default", () => {
    const c = loadConfig({ configPath: "x.json", readFile: () => '{"auto_activities":"yes"}' })
    expect(c.auto_activities).toBe(true)
  })

  it("auto_activities wins when present; legacy auto_checkin is used when absent", () => {
    expect(loadConfig({ configPath: "x", readFile: () => '{"auto_activities":false}' }).auto_activities).toBe(false)
    expect(loadConfig({ configPath: "x", readFile: () => '{"auto_checkin":false}' }).auto_activities).toBe(false)
    expect(loadConfig({ configPath: "x", readFile: () => '{"auto_activities":true,"auto_checkin":false}' }).auto_activities).toBe(true)
    expect(loadConfig({ configPath: "x", readFile: () => '{"auto_activities":"yes"}' }).auto_activities).toBe(true)
  })

  it("a legacy auto_checkin=false is honoured until auto_activities is written", () => {
    // A pre-rename config has no auto_activities key at all.
    const { auto_activities: _omitted, ...legacy } = DEFAULT_CONFIG
    const { deps, read } = mk(JSON.stringify({ ...legacy, auto_checkin: false }))
    expect(loadConfig({ configPath: "x.json", readFile: read }).auto_activities).toBe(false)
    expect(setSettings(deps, 10, false, true).ok).toBe(true)
    expect(JSON.parse(read()!).auto_activities).toBe(true)
    expect(loadConfig({ configPath: "x.json", readFile: read }).auto_activities).toBe(true)
  })
})
