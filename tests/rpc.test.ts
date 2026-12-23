import { describe, expect, it } from "bun:test"
import { CodebuddyQuota } from "../rpc"

describe("CodebuddyQuota contract", () => {
  it("registers under the v2 plugin id with read + login methods", () => {
    expect(CodebuddyQuota.id).toBe("codebuddy-quota")
    expect(Object.keys(CodebuddyQuota.methods)).toEqual([
      "read", "login", "config", "setConfig", "setModelMapping", "setModelExcluded", "listModels", "listUnmapped", "listModelsDev",
      "checkinClaim", "travelClaim", "travelDepart", "listAccounts", "switchAccount", "renameAccount", "removeAccount",
    ])
  })

  it("config has no input keys and returns settings plus model limits", () => {
    const config = CodebuddyQuota.methods.config as unknown as {
      input: { properties: Record<string, unknown>; additionalProperties: boolean }
      output: {
        properties: Record<string, unknown>
        required: string[]
        additionalProperties: boolean
      }
    }
    // A minimal object schema may omit `properties` entirely; either way no input keys.
    expect(Object.keys(config.input.properties ?? {})).toEqual([])
    expect(config.input.additionalProperties).toBe(false)
    expect(config.output.additionalProperties).toBe(false)
    expect(config.output.required).toEqual([
      "refreshMinutes", "overwrite_config", "auto_activities", "contextK", "outputK",
    ])
    expect(Object.keys(config.output.properties)).toEqual([
      "refreshMinutes", "overwrite_config", "auto_activities", "contextK", "outputK",
    ])
  })


  it("read input accepts an optional site and accountId and rejects other keys", () => {
    const input = CodebuddyQuota.methods.read.input as {
      properties: Record<string, Record<string, unknown>>
      required?: string[]
      additionalProperties: boolean
    }
    expect(Object.keys(input.properties)).toEqual(["site", "accountId"])
    expect(input.properties.accountId.type).toEqual(["string", "null"])
    expect(input.required ?? []).toEqual([])
    expect(input.additionalProperties).toBe(false)
  })

  it("read output declares site + sites (with accounts/activeId) required", () => {
    const out = CodebuddyQuota.methods.read.output as unknown as {
      required: string[]
      additionalProperties: boolean
      properties: Record<string, unknown>
    }
    expect(out.additionalProperties).toBe(false)
    expect(out.required).toContain("site")
    expect(out.required).toContain("sites")
    expect(Object.keys(out.properties).sort()).toEqual([
      "ageSeconds", "cached", "checkin", "cycleEnd", "cycleStart", "error", "fetchedAt", "ok", "rateLimits", "remaining", "resetAt", "site", "sites", "stale", "total", "travel", "used",
    ])
    expect(out.required).not.toContain("travel")
    const travel = out.properties.travel as unknown as {
      type: string[]
      properties: Record<string, Record<string, unknown>>
      required: string[]
      additionalProperties: boolean
    }
    expect(travel.type).toEqual(["object", "null"])
    expect(travel.additionalProperties).toBe(false)
    expect(travel.required).toEqual([
      "site", "active", "state", "canDepart", "canClaim", "rewardCredit", "arriveAt", "fetchedAt", "stale", "error",
    ])
    expect(Object.keys(travel.properties).sort()).toEqual([
      "active", "arriveAt", "canClaim", "canDepart", "error", "fetchedAt", "rewardCredit", "site", "stale", "state",
    ])
    expect(travel.properties.state.enum).toEqual(["idle", "traveling", "arrived", "done"])
    expect(travel.properties.arriveAt.type).toEqual(["number", "null"])
    expect(travel.properties.fetchedAt.type).toEqual(["string", "null"])
    expect(travel.properties.error.type).toEqual(["string", "null"])
    const rateLimits = out.properties.rateLimits as unknown as {
      items: { required: string[]; properties: Record<string, unknown>; additionalProperties: boolean }
    }
    expect(rateLimits.items.additionalProperties).toBe(false)
    expect(rateLimits.items.required).toEqual(["site", "accountId", "model", "message", "unlockAt"])
    expect(Object.keys(rateLimits.items.properties).sort()).toEqual(["accountId", "message", "model", "site", "unlockAt"])
    const sites = out.properties.sites as unknown as { items: { required: string[]; properties: Record<string, unknown> } }
    expect(sites.items.required).toEqual(["site", "available", "accounts", "activeId"])
    expect(Object.keys(sites.items.properties).sort()).toEqual(["accounts", "activeId", "available", "site"])
  })

  it("login input requires site, output has ok/error", () => {
    const login = CodebuddyQuota.methods.login as unknown as {
      input: { required: string[] }
      output: { properties: Record<string, unknown>; required: string[] }
    }
    expect(login.input.required).toEqual(["site"])
    expect(Object.keys(login.output.properties).sort()).toEqual(["error", "ok"])
  })
})

describe("settings RPC methods", () => {
  type Schema = {
    properties: Record<string, Record<string, unknown>>
    required: string[]
    additionalProperties: boolean
  }
  const m = (name: string) =>
    CodebuddyQuota.methods[name as keyof typeof CodebuddyQuota.methods] as unknown as {
      input: Schema
      output: Schema
    }

  it("setConfig bounds refreshMinutes to 1..30 and model limits to 1..20000", () => {
    const s = m("setConfig")
    const rm = s.input.properties.refreshMinutes
    expect(rm.type).toBe("integer")
    expect(rm.minimum).toBe(1)
    expect(rm.maximum).toBe(30)
    for (const key of ["contextK", "outputK"]) {
      expect(s.input.properties[key].type).toBe("integer")
      expect(s.input.properties[key].minimum).toBe(1)
      expect(s.input.properties[key].maximum).toBe(20000)
      expect(s.output.properties[key].type).toBe("number")
    }
    expect(Object.keys(s.input.properties).sort()).toEqual([
      "auto_activities", "contextK", "outputK", "overwrite_config", "refreshMinutes",
    ])
    expect(s.input.required).toEqual([])
    expect(s.input.additionalProperties).toBe(false)
    expect(Object.keys(s.output.properties).sort()).toEqual([
      "auto_activities", "contextK", "error", "ok", "outputK", "overwrite_config", "refreshMinutes",
    ])
    expect(s.output.required.sort()).toEqual([
      "auto_activities", "contextK", "error", "ok", "outputK", "overwrite_config", "refreshMinutes",
    ])
    expect(s.output.additionalProperties).toBe(false)
  })

  it("checkinClaim and account methods declare their required inputs", () => {
    expect(Object.keys(m("checkinClaim").input.properties).sort()).toEqual(["accountId", "site"])
    expect(m("checkinClaim").input.properties.accountId.type).toEqual(["string", "null"])
    expect(m("checkinClaim").input.required).toEqual(["site"])
    expect(m("checkinClaim").input.additionalProperties).toBe(false)
    expect(m("checkinClaim").output.required).toEqual(["ok", "alreadyCheckedIn", "credit", "error"])
    expect(m("switchAccount").input.required).toEqual(["site", "id"])
    expect(m("renameAccount").input.required).toEqual(["site", "id", "label"])
    expect(m("removeAccount").input.required).toEqual(["site", "id"])
    expect(m("listAccounts").output.required).toEqual(["sites"])
  })

  it("travelClaim takes site + optional accountId and returns ok/credit/error", () => {
    const s = m("travelClaim")
    expect(Object.keys(s.input.properties).sort()).toEqual(["accountId", "site"])
    expect(s.input.properties.accountId.type).toEqual(["string", "null"])
    expect(s.input.required).toEqual(["site"])
    expect(s.input.additionalProperties).toBe(false)
    expect(Object.keys(s.output.properties).sort()).toEqual(["credit", "error", "ok"])
    expect(s.output.required).toEqual(["ok", "credit", "error"])
    expect(s.output.properties.credit.type).toBe("number")
    expect(s.output.properties.error.type).toEqual(["string", "null"])
    expect(s.output.additionalProperties).toBe(false)
  })

  it("travelDepart takes site + optional accountId and returns ok/error", () => {
    const s = m("travelDepart")
    expect(Object.keys(s.input.properties).sort()).toEqual(["accountId", "site"])
    expect(s.input.properties.accountId.type).toEqual(["string", "null"])
    expect(s.input.required).toEqual(["site"])
    expect(s.input.additionalProperties).toBe(false)
    expect(Object.keys(s.output.properties).sort()).toEqual(["error", "ok"])
    expect(s.output.required).toEqual(["ok", "error"])
    expect(s.output.properties.error.type).toEqual(["string", "null"])
    expect(s.output.additionalProperties).toBe(false)
  })

  it("setModelExcluded takes codebuddyId/excluded and returns ok/error", () => {
    const s = m("setModelExcluded")
    expect(Object.keys(s.input.properties).sort()).toEqual(["codebuddyId", "excluded"])
    expect(s.input.required.sort()).toEqual(["codebuddyId", "excluded"])
    expect(s.input.additionalProperties).toBe(false)
    expect(Object.keys(s.output.properties).sort()).toEqual(["error", "ok"])
  })

  it("listModels returns models annotated with provider and providerName", () => {
    const s = m("listModels")
    expect(Object.keys(s.input.properties ?? {})).toEqual([])
    const items = (s.output.properties.models as unknown as { items: Schema }).items
    expect(Object.keys(items.properties).sort()).toEqual([
      "excluded", "id", "mapped", "name", "provider", "providerName",
    ])
    expect(items.additionalProperties).toBe(false)
    expect(items.required.sort()).toEqual([
      "excluded", "id", "mapped", "name", "provider", "providerName",
    ])
  })

  it("setModelMapping takes codebuddyId/provider/model and returns ok/error", () => {
    const s = m("setModelMapping")
    expect(Object.keys(s.input.properties).sort()).toEqual(["codebuddyId", "model", "provider"])
    expect(s.input.required.sort()).toEqual(["codebuddyId", "model", "provider"])
    expect(s.input.additionalProperties).toBe(false)
    expect(Object.keys(s.output.properties).sort()).toEqual(["error", "ok"])
    expect(s.output.additionalProperties).toBe(false)
  })

  it("listUnmapped takes an optional site and returns models of {id,name}", () => {
    const s = m("listUnmapped")
    expect(Object.keys(s.input.properties ?? {})).toEqual(["site"])
    expect(s.input.required ?? []).toEqual([])
    expect(s.input.additionalProperties).toBe(false)
    const items = (s.output.properties.models as unknown as { items: Schema }).items
    expect(Object.keys(items.properties).sort()).toEqual(["id", "name"])
    expect(items.additionalProperties).toBe(false)
  })

  it("listModelsDev reports catalog status and providers of {id,name,models}", () => {
    const s = m("listModelsDev")
    expect(Object.keys(s.input.properties ?? {})).toEqual([])
    expect(Object.keys(s.output.properties).sort()).toEqual([
      "catalogStatus", "catalogVersion", "providers", "supportedCatalogVersion",
    ])
    expect(s.output.required.sort()).toEqual([
      "catalogStatus", "catalogVersion", "providers", "supportedCatalogVersion",
    ])
    const items = (s.output.properties.providers as unknown as { items: Schema }).items
    expect(Object.keys(items.properties).sort()).toEqual(["id", "models", "name"])
    const modelItems = (items.properties.models as unknown as { items: Schema }).items
    expect(Object.keys(modelItems.properties).sort()).toEqual(["id", "name"])
    expect(modelItems.additionalProperties).toBe(false)
  })
})
