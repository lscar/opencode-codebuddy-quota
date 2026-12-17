import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { accountActionOptions, allowedProviders, applyWriteResult, accountsForSite, accountSummary, intervalOptions, makeConfigQueue, OFFICIAL_PROVIDERS, parseInterval, toChineseError, toSearchOptions } from "./settings-logic"
import type { SiteInfo } from "../shared"

describe("intervalOptions", () => {
  it("offers 5/10/15/20/30 minutes with matching labels", () => {
    expect(intervalOptions()).toEqual([
      { value: "5", label: "5 分钟" },
      { value: "10", label: "10 分钟" },
      { value: "15", label: "15 分钟" },
      { value: "20", label: "20 分钟" },
      { value: "30", label: "30 分钟" },
    ])
  })
})

describe("parseInterval", () => {
  it("parses a valid choice", () => {
    expect(parseInterval("15")).toBe(15)
  })

  it("returns null for missing or out-of-range values", () => {
    expect(parseInterval(undefined)).toBeNull()
    expect(parseInterval("0")).toBeNull()
    expect(parseInterval("99")).toBeNull()
    expect(parseInterval("abc")).toBeNull()
  })
})

describe("toSearchOptions", () => {
  it("flattens providers into grouped options with a parseable value", () => {
    const options = toSearchOptions([
      { id: "deepseek", models: [{ id: "deepseek-v4", name: "DeepSeek V4" }] },
    ])
    expect(options).toEqual([
      {
        title: "deepseek-v4",
        value: JSON.stringify({ provider: "deepseek", model: "deepseek-v4" }),
        description: "deepseek",
        group: "deepseek",
      },
    ])
  })

  it("round-trips the value back to provider+model", () => {
    const [option] = toSearchOptions([
      { id: "zhipuai", models: [{ id: "glm-5.3", name: "GLM-5.3" }] },
    ])
    expect(JSON.parse(option.value)).toEqual({ provider: "zhipuai", model: "glm-5.3" })
  })

  it("spans providers so one search covers them all", () => {
    const options = toSearchOptions([
      { id: "a", models: [{ id: "flash-1", name: "Flash 1" }] },
      { id: "b", models: [{ id: "flash-2", name: "Flash 2" }] },
    ])
    expect(options.map((o) => o.group)).toEqual(["a", "b"])
  })
})

describe("provider allow-list", () => {
  it("keeps the official providers plus any the user already maps to", () => {
    const allowed = allowedProviders(["my-custom"])
    expect(allowed.has("deepseek")).toBe(true)
    expect(allowed.has("my-custom")).toBe(true)
    expect(allowed.has("openrouter")).toBe(false)
  })

  it("excludes aggregator providers the catalog carries but CodeBuddy never uses", () => {
    const options = toSearchOptions(
      [
        { id: "deepseek", models: [{ id: "deepseek-v4", name: "V4" }] },
        { id: "openrouter", models: [{ id: "x", name: "X" }] },
        { id: "nano-gpt", models: [{ id: "y", name: "Y" }] },
      ],
      allowedProviders(),
    )
    expect(options.map((o) => o.group)).toEqual(["deepseek"])
  })

  it("includes a user-mapped provider the official list omits", () => {
    const options = toSearchOptions(
      [{ id: "some-vendor", models: [{ id: "m", name: "M" }] }],
      allowedProviders(["some-vendor"]),
    )
    expect(options.map((o) => o.group)).toEqual(["some-vendor"])
  })

  it("keeps the official list small enough that search stays responsive", () => {
    expect(OFFICIAL_PROVIDERS.length).toBeLessThan(40)
  })

  it("does not list a provider models.dev lacks (an empty group in the picker)", () => {
    // Guards the hand-kept list: baidu/bytedance were here once and rendered empty.
    const catalogProviders = new Set(["deepseek", "google", "minimax-cn", "moonshotai", "openai", "stepfun",
      "tencent-token-plan", "tencent-tokenhub", "xai", "xiaomi", "zhipuai", "anthropic", "alibaba", "meta",
      "mistral", "nvidia"])
    for (const id of OFFICIAL_PROVIDERS) expect(catalogProviders.has(id)).toBe(true)
  })
})

describe("toChineseError", () => {
  it("maps known English server errors to Chinese", () => {
    expect(toChineseError("settings editing is unavailable", "兜底")).toBe("设置编辑不可用")
    expect(toChineseError("codebuddyId is required", "兜底")).toBe("缺少模型标识")
    expect(toChineseError("refresh_minutes must be an integer from 1 to 30", "兜底")).toBe("刷新间隔须为 1 到 30 的整数")
    expect(toChineseError("could not write the config", "兜底")).toBe("写入配置失败")
    expect(toChineseError("overwrite_config must be a boolean", "兜底")).toBe("覆盖配置开关须为布尔值")
  })

  it("maps account errors and the new boolean field", () => {
    expect(toChineseError("active account cannot be removed", "兜底")).toBe("当前账号不可删除，请先切换到其他账号")
    expect(toChineseError("no such account", "兜底")).toBe("账号不存在")
    expect(toChineseError("auto_checkin must be a boolean", "兜底")).toBe("签到开关须为布尔值")
  })

  it("uses the Chinese fallback for unrecognised or empty errors", () => {
    expect(toChineseError("some new english error", "无法保存")).toBe("无法保存")
    expect(toChineseError(null, "无法保存")).toBe("无法保存")
    expect(toChineseError(undefined, "无法保存")).toBe("无法保存")
  })
})

describe("applyWriteResult", () => {
  const current = { refreshMinutes: 10, overwrite: false }

  it("on success shows the requested values", () => {
    expect(applyWriteResult(current, { ok: true, refreshMinutes: 20, overwrite_config: true }, { refreshMinutes: 20, overwrite_config: true }))
      .toEqual({ refreshMinutes: 20, overwrite: true })
  })

  it("on failure restores the disk snapshot, not stale boot scalars", () => {
    // Disk says ON, a failed attempt to turn OFF must keep ON in the UI.
    expect(applyWriteResult(current, { ok: false, refreshMinutes: 20, overwrite_config: true }, { refreshMinutes: 20, overwrite_config: false }))
      .toEqual({ refreshMinutes: 20, overwrite: true })
  })

  it("missing fields keep current values and never invent state", () => {
    expect(applyWriteResult(current, { ok: false }, { refreshMinutes: 20 }))
      .toEqual(current)
    expect(applyWriteResult(current, { ok: true }, { refreshMinutes: 20, overwrite_config: true }))
      .toEqual({ refreshMinutes: 20, overwrite: true })
  })

  it("success with only one field fills the other from the response", () => {
    // The server echoes both fields; a single-field request still gets a full
    // snapshot back, and each field falls back independently.
    expect(applyWriteResult(current, { ok: true, refreshMinutes: 20 }, { refreshMinutes: 20 }))
      .toEqual({ refreshMinutes: 20, overwrite: false })
    expect(applyWriteResult(current, { ok: true, overwrite_config: true }, { overwrite_config: true }))
      .toEqual({ refreshMinutes: 10, overwrite: true })
  })

  it("failure with only one snapshot field keeps the other current", () => {
    expect(applyWriteResult(current, { ok: false, refreshMinutes: 20 }, { refreshMinutes: 20 }))
      .toEqual({ refreshMinutes: 20, overwrite: false })
    expect(applyWriteResult(current, { ok: false, overwrite_config: true }, { overwrite_config: true }))
      .toEqual({ refreshMinutes: 10, overwrite: true })
  })
})

describe("accountActionOptions", () => {
  it("offers a working remove action for a non-active account", () => {
    expect(accountActionOptions(false)).toEqual([
      { title: "重命名", value: "rename" },
      { title: "清除别名", value: "clear" },
      { title: "删除账号", value: "remove" },
    ])
  })

  it("shows a visible, non-executing hint for the active account", () => {
    const options = accountActionOptions(true)
    const remove = options.find((o) => o.value.startsWith("remove"))
    expect(remove?.title).toBe("删除账号（当前账号不可删）")
    expect(remove?.description).toContain("请先切换")
    // It must never expose the executable "remove" value for the active account.
    expect(options.some((o) => o.value === "remove")).toBe(false)
  })
})

describe("accountsForSite", () => {
  it("offers only the given site's accounts", () => {
    const sites: SiteInfo[] = [
      { site: "cn", available: true, accounts: [{ id: "cn:1", label: "国内号" }], activeId: "cn:1" },
      { site: "intl", available: true, accounts: [{ id: "intl:1", label: "国际号" }], activeId: "intl:1" },
    ]
    expect(accountsForSite(sites, "cn")).toEqual([{ id: "cn:1", label: "国内号", site: "cn" }])
    expect(accountsForSite(sites, "intl")).toEqual([{ id: "intl:1", label: "国际号", site: "intl" }])
    expect(accountsForSite(sites, "intl").some((a) => a.site === "cn")).toBe(false)
  })

  it("returns an empty list when the site is unknown", () => {
    expect(accountsForSite([], "cn")).toEqual([])
  })
})

describe("accountSummary", () => {
  it("marks the active account and lists the other labels", () => {
    expect(accountSummary({
      accounts: [{ id: "cn:1", label: "公司账号" }, { id: "cn:2", label: "个人-国内号" }],
      activeId: "cn:2",
    })).toBe("2 个账号 · 公司账号、个人-国内号（当前）")
  })

  it("says not logged in when a site has no accounts", () => {
    expect(accountSummary({ accounts: [], activeId: null })).toBe("未登录")
  })

  it("clips a long list instead of overflowing the row", () => {
    const long = Array.from({ length: 8 }, (_, i) => ({ id: `cn:${i}`, label: `非常长的账号别名${i}` }))
    const text = accountSummary({ accounts: long, activeId: "cn:0" })
    expect(text.length).toBeLessThanOrEqual(80)
    expect(text.endsWith("…")).toBe(true)
  })
})

describe("makeConfigQueue", () => {
  it("serialises writes so each starts only after the previous settles", async () => {
    const queue = makeConfigQueue()
    const order: string[] = []
    let releaseFirst!: () => void
    const first = new Promise<void>((r) => { releaseFirst = r })
    const p1 = queue(async () => { order.push("start-1"); await first; order.push("end-1"); return 1 })
    const p2 = queue(async () => { order.push("start-2"); return 2 })
    await Promise.resolve()
    expect(order).toEqual(["start-1"])
    releaseFirst()
    expect(await p1).toBe(1)
    expect(await p2).toBe(2)
    expect(order).toEqual(["start-1", "end-1", "start-2"])
  })

  it("still runs later tasks when an earlier one rejects", async () => {
    const queue = makeConfigQueue()
    const p1 = queue(async () => { throw new Error("boom") })
    const p2 = queue(async () => 2)
    expect(await p1.catch((e: Error) => e.message)).toBe("boom")
    expect(await p2).toBe(2)
  })
})

// Source-text smoke checks only: the behaviour of the extracted helpers
// (applyWriteResult / toChineseError) is covered by real assertions above.
describe("settings page wiring (smoke)", () => {
  const tsx = readFileSync(join(import.meta.dir, "settings.tsx"), "utf8")

  it("wires the model list, switches and overwrite warning", () => {
    expect(tsx).toContain("listModels({})")
    expect(tsx).toContain("<Switch")
    expect(tsx).toContain("setModelExcluded({")
    expect(tsx).toContain("setModelMapping({")
  })

  it("groups the page into four sections in order", () => {
    const at = (s: string) => tsx.indexOf(s)
    expect(at('<Section title="额度刷新">')).toBeGreaterThan(-1)
    expect(at('<Section title="额度刷新">')).toBeLessThan(at('<Section title="账号">'))
    expect(at('<Section title="账号">')).toBeLessThan(at('<Section title="模型">'))
    expect(at('<Section title="模型">')).toBeLessThan(at('<Section title="高级">'))
    expect(at("升级时覆盖配置")).toBeGreaterThan(at('<Section title="高级">'))
  })

  it("wires the auto-checkin switch and account management", () => {
    expect(tsx).toContain("auto_checkin")
    expect(tsx).toContain("listAccounts({})")
    expect(tsx).toContain("removeAccount({")
    expect(tsx).toContain("renameAccount({")
    expect(tsx).not.toContain("<li>过滤开关写入")
    expect(tsx).toContain("manageAccounts(s.site)")
    expect(tsx).not.toContain("sites().flatMap")
    expect(tsx).toContain("accountSummary(s)")
    expect(tsx).toContain("<For each={models()}>")
    expect(tsx).not.toContain("models().map(")
    expect(tsx).toContain("sitesLoaded")
  })
})

describe("模型过滤开关语义", () => {
  const tsx = readFileSync(join(import.meta.dir, "settings.tsx"), "utf8")
  it("开关开=显示：checked 取反 excluded", () => {
    expect(tsx).toContain("checked={!m.excluded}")
    expect(tsx).toContain("onChange={(v) => void changeExcluded(m, !v)}")
  })
  it("label 文案为 显示 xxx，被排除时显示过滤说明", () => {
    expect(tsx).toContain("label={`显示 ${m.id}`}")
    expect(tsx).toContain('description={m.excluded ? "已过滤：该模型不会加入本地 provider" : undefined}')
    expect(tsx).not.toContain("label={`过滤 ${m.id}`}")
  })
})
