import { describe, expect, it } from "bun:test"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
const picker = require("./model-picker.js") as Record<string, any>

const providers = [
  {
    id: "deepseek",
    name: "DeepSeek",
    models: [{ id: "deepseek-v4", name: "DeepSeek V4" }],
  },
  {
    id: "openai",
    name: "OpenAI",
    models: [
      { id: "gpt-5.4", name: "GPT 5.4" },
      { id: "gpt-6-sol", name: "GPT 6 Sol" },
    ],
  },
  {
    id: "saygm",
    name: "SayGM",
    models: [{ id: "gpt-4o-neon", name: "GPT 4o Neon" }],
  },
]

describe("createModelIndex", () => {
  it("all() returns every item sorted by provider name then model", () => {
    const index = picker.createModelIndex(providers)
    const all = index.all()
    expect(all.map((x: any) => `${x.providerName}/${x.model}`)).toEqual([
      "DeepSeek/deepseek-v4",
      "OpenAI/gpt-5.4",
      "OpenAI/gpt-6-sol",
      "SayGM/gpt-4o-neon",
    ])
  })

  it("search('gpt') matches model prefixes across vendors but not deepseek-v4", () => {
    const index = picker.createModelIndex(providers)
    const found = index.search("gpt")
    const ids = found.map((x: any) => x.model)
    expect(ids).toContain("gpt-5.4")
    expect(ids).toContain("gpt-6-sol")
    expect(ids).toContain("gpt-4o-neon")
    expect(ids).not.toContain("deepseek-v4")
  })

  it("search('openai') matches every model of that vendor by name", () => {
    const index = picker.createModelIndex(providers)
    const found = index.search("openai")
    expect(found.map((x: any) => x.model).sort()).toEqual(["gpt-5.4", "gpt-6-sol"])
  })

  it("search('') returns the full sorted list", () => {
    const index = picker.createModelIndex(providers)
    expect(index.search("")).toEqual(index.all())
  })
})
