import { describe, expect, it } from "bun:test"
import { allowedProviders, intervalOptions, OFFICIAL_PROVIDERS, parseInterval, toSearchOptions } from "./settings-logic"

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
