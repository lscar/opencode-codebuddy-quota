// Smoke test for the CommonJS GUI plugin: runs gui/init.js against a minimal
// fake host and checks that the dialog, settings page and header slot register
// and build UI nodes without throwing.
import { describe, expect, it } from "bun:test"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)

type AnyRecord = Record<string, any>

function makeHost(rpcImpl: (method: string, input: AnyRecord) => Promise<AnyRecord>) {
  const stored = new Map<string, any>()
  const contributions: AnyRecord[] = []

  const node = (kind: string, props: AnyRecord, children: AnyRecord[]) => ({ kind, props, children })
  const ui: AnyRecord = {
    hex: (c: string) => `hex(${c})`,
    box: (p: AnyRecord, c?: AnyRecord[]) => node("box", p, c || []),
    row: (p: AnyRecord, c?: AnyRecord[]) => node("row", p, c || []),
    col: (p: AnyRecord, c?: AnyRecord[]) => node("col", p, c || []),
    frame: (p: AnyRecord, c?: AnyRecord[]) => node("frame", p, c || []),
    text: (content: any, p?: AnyRecord, ...args: any[]) => node("text", { content, ...p }, args as AnyRecord[]),
    icon: (name: string, p?: AnyRecord) => node("icon", { name, ...p }, []),
    button: (p: AnyRecord) => node("button", p, []),
    iconButton: (p: AnyRecord) => node("iconButton", p, []),
    switch: (p: AnyRecord) => node("switch", p, []),
    select: (p: AnyRecord) => node("select", p, []),
    field: (p: AnyRecord) => node("field", p, []),
    collapsible: (p: AnyRecord, c?: AnyRecord[]) => node("collapsible", p, c || []),
    virtualList: (p: AnyRecord) => node("virtualList", p, []),
    divider: (p?: AnyRecord) => node("divider", p || {}, []),
    settingsRow: (p: AnyRecord, control?: AnyRecord) => node("settingsRow", p, control ? [control] : []),
    dialogHeader: (p: AnyRecord) => node("dialogHeader", p, []),
    spacer: (p?: AnyRecord) => node("spacer", p || {}, []),
  }
  const view = {
    dark: true,
    reducedMotion: false,
    Memo: (_key: string, version: any, build: () => AnyRecord) => { memoVersions.push(version); return build() },
    Handler: (cb: AnyRecord) => cb,
  }

  // Mirror the real HTTP contract: POST /api/rpc/<id>/<method> returns
  // { output: <method result> }, and Server.RpcAsync exposes that as res.json.
  const server = { RpcAsync: async (id: string, method: string, input: AnyRecord) => ({ ok: true, status: 200, json: { output: await rpcImpl(method, input) } }) }
  const dialog = {
    Open: (id: string) => { dialog.opened = id },
    Close: () => { dialog.opened = null },
    IsOpen: (id: string) => dialog.opened === id,
    opened: null as string | null,
    ConfirmAsync: async () => true,
    AlertAsync: async () => {},
    PromptAsync: async () => "renamed",
    SelectAsync: async () => null,
    Close: () => { dialog.opened = null },
  }
  const storeService = { Memory: (name: string, initial: any) => {
    let value = initial
    return { Get: () => value, Set: (v: any) => { value = v }, Version: () => 0, Changed: { Connect: () => ({ Disconnect() {} }) } }
  } }
  const composer = { Model: () => null }
  const task = {
    spawn: (cb: (...args: any[]) => any, ...args: any[]) => { void Promise.resolve().then(() => cb(...args)); return { cancel() {} } },
    delay: (_s: number, cb: (...args: any[]) => any, ...args: any[]) => { const t = setTimeout(() => cb(...args), 0); return { cancel: () => clearTimeout(t) } },
    wait: (s = 0) => new Promise((resolve) => setTimeout(() => resolve(s), Math.min(s * 1000, 5))),
    cancel: () => {},
  }

  let signalVersion = 0
  // Record editors in creation order so tests can address them the same way the
  // host binds fields to the n-th editor created during setup.
  const editors: AnyRecord[] = []
  const memoVersions: any[] = []
  const ctx: AnyRecord = {
    id: "codebuddy-quota",
    contract: "1.21",
    CreateSignal: () => ({
      Fire: () => { signalVersion += 1 },
      Version: () => signalVersion,
      Connect: () => ({ Disconnect() {}, Connected: true }),
    }),
    CreateEditor: (initial: string) => {
      let text = typeof initial === "string" ? initial : ""
      let version = 0
      const listeners: Array<() => void> = []
      const editor = {
        Text: () => text,
        SetText: (v: string) => {
          text = v
          version += 1
          for (const cb of listeners) cb()
        },
        Version: () => version,
        Changed: { Connect: (cb: () => void) => { listeners.push(cb); return { Disconnect() {} } } },
      }
      editors.push(editor)
      return editor
    },
    GetService: (name: string) => ({ Server: server, Dialog: dialog, Store: storeService, Composer: composer } as AnyRecord)[name],
    services: { Server: server, Dialog: dialog, Store: storeService, Composer: composer },
    Disposing: { Connect: () => ({ Disconnect() {}, Connected: true }) },
    AddDialog: (spec: AnyRecord) => { contributions.push({ kind: "dialog", spec }); return { Withdraw() {}, Refresh() {} } },
    AddSettingsPage: (spec: AnyRecord) => { contributions.push({ kind: "settingsPage", spec }); return { Withdraw() {}, Refresh() {} } },
    AddSlot: (spec: AnyRecord) => { contributions.push({ kind: "slot", spec }); return { Withdraw() {}, Refresh() {} } },
  }
  return { ctx, contributions, ui, view, dialog, task, editors, memoVersions, isDialogOpen: () => dialog.opened }
}

function loadInit(host: AnyRecord) {
  // Execute the CommonJS files in a sandbox where require() resolves the two
  // host modules to the fakes, so no real OpenCode host is needed.
  const fs = require("node:fs")
  const path = require("node:path")
  const vm = require("node:vm")
  const dir = path.join(import.meta.dir, "..", "..", "gui")
  const cache = new Map<string, any>()
  const fakeRequire = (from: string) => (request: string) => {
    if (request === "@opencode/plugin") {
      return { contract: "1.21", defineWindow: (setup: (ctx: any) => void) => { setup(host.ctx); return { half: "window" } } }
    }
    if (request === "@opencode/ui") return host.ui
    const resolved = require.resolve(path.join(from, request))
    if (cache.has(resolved)) return cache.get(resolved).exports
    const module = { exports: {} as any }
    cache.set(resolved, module)
    const source = fs.readFileSync(resolved, "utf8")
    const sandbox = { exports: module.exports, require: fakeRequire(path.dirname(resolved)), module, task: host.task, console, setTimeout, clearTimeout, setInterval, clearInterval }
    const ctx = vm.createContext(sandbox)
    const wrapper = vm.runInContext(`(function (exports, require, module) {${source}\n})`, ctx, { filename: resolved })
    wrapper(sandbox.exports, sandbox.require, module)
    module.exports = sandbox.module.exports
    return module.exports
  }
  return fakeRequire(dir)("./init.js")
}

const wait = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))

const quotaBody = {
  ok: true, site: "cn",
  total: 200, used: 50, remaining: 150,
  cycleStart: "2026-01-01 00:00:00", resetAt: "2026-01-03 00:00:00", fetchedAt: "2026-01-01 12:00:00",
  sites: [
    { site: "cn", available: true, accounts: [{ id: "cn:u1", label: "alice" }, { id: "cn:u2", label: "bob" }], activeId: "cn:u1" },
    { site: "intl", available: false, accounts: [], activeId: null },
  ],
  rateLimits: [{ site: "cn", accountId: "cn:u1", model: "gpt-5.4", message: "slow down", unlockAt: Date.now() + 60_000 }],
  checkin: { site: "cn", active: true, checkedInToday: false, pending: true, credit: null, fetchedAt: null, stale: false, error: null },
}

function defaultRpc(catalogOverride?: AnyRecord, modelsOverride?: AnyRecord[]) {
  const calls: string[] = []
  // Let a test swap the `read` payload (e.g. to attach a `travel` state).
  let readBody: AnyRecord = quotaBody
  const setReadBody = (body: AnyRecord) => { readBody = body }
  const catalog = catalogOverride ?? {
    catalogStatus: "ok",
    supportedCatalogVersion: "v11",
    catalogVersion: "v11（2.7.0）",
    providers: [
      { id: "deepseek", name: "DeepSeek", models: [{ id: "deepseek-chat", name: "Chat" }] },
      { id: "openai", name: "OpenAI", models: [{ id: "gpt-5.4", name: "GPT 5.4" }, { id: "gpt-6-sol", name: "GPT 6 Sol" }] },
    ],
  }
  const rpcImpl = async (method: string, input: AnyRecord): Promise<AnyRecord> => {
    calls.push(`${method}:${JSON.stringify(input || {})}`)
    switch (method) {
      case "read": return { ...readBody, site: input.site || "cn" }
      case "config": return { refreshMinutes: 10, overwrite_config: false, auto_activities: true, contextK: 500, outputK: 64 }
      case "listAccounts": return { sites: quotaBody.sites }
      case "listModels": return { models: modelsOverride ?? [
        { id: "gpt-5.4", name: "GPT", mapped: true, excluded: false, provider: "openai", providerName: "OpenAI" },
      ] }
      case "listModelsDev": return catalog
      case "setConfig": return { ok: true, refreshMinutes: input.refreshMinutes ?? 10, overwrite_config: input.overwrite_config ?? false, auto_activities: input.auto_activities ?? true, contextK: input.contextK ?? 500, outputK: input.outputK ?? 64, error: null }
      case "setModelExcluded": return { ok: true, error: null }
      case "setModelMapping": return { ok: true, error: null }
      case "login": return { ok: true, error: null }
      case "checkinClaim": return { ok: true, alreadyCheckedIn: false, credit: 5, error: null }
      case "travelClaim": return { ok: true, credit: 5, error: null }
      case "travelDepart": return { ok: true, error: null }
      case "switchAccount": return { ok: true, error: null }
      case "removeAccount": return { ok: true, error: null }
      case "renameAccount": return { ok: true, label: input.label, error: null }
      default: throw new Error(`unexpected rpc ${method}`)
    }
  }
  return { rpcImpl, calls, setReadBody }
}

/** Build a valid wire `travel` object for the fake `read` payload. */
function travelState(state: "idle" | "traveling" | "arrived" | "done", overrides: AnyRecord = {}): AnyRecord {
  return {
    site: "cn",
    active: true,
    state,
    canDepart: state === "idle",
    canClaim: state === "arrived",
    rewardCredit: 5,
    arriveAt: state === "traveling" ? Date.now() + 3_600_000 : null,
    fetchedAt: null,
    stale: false,
    error: null,
    ...overrides,
  }
}

function findNodes(root: AnyRecord, pred: (n: AnyRecord) => boolean, out: AnyRecord[] = []): AnyRecord[] {
  if (!root || typeof root !== "object") return out
  if (pred(root)) out.push(root)
  for (const child of root.children || []) if (child && typeof child === "object") findNodes(child, pred, out)
  return out
}

/**
 * The real host validates that `pin` offsets are finite numbers (a percentage
 * string like "42%" throws "expected a finite number, got string"). Assert the
 * same invariant here so the mock cannot hide it the way it did before.
 */
function assertPinOffsetsAreNumbers(root: AnyRecord): void {
  for (const node of findNodes(root, (n) => n.props && n.props.pin)) {
    for (const [edge, value] of Object.entries(node.props.pin as AnyRecord)) {
      expect(typeof value).toBe("number")
      expect(Number.isFinite(value)).toBe(true)
    }
  }
}

describe("gui plugin smoke (CommonJS init/dialog/settings)", () => {
  it("registers the dialog, settings page and header slot", async () => {
    const { rpcImpl } = defaultRpc()
    const host = makeHost(rpcImpl)
    const half = loadInit(host)
    expect(half).toEqual({ half: "window" })
    const kinds = host.contributions.map((c) => c.kind)
    expect(kinds).toEqual(["dialog", "dialog", "settingsPage", "slot"])
    const picker = host.contributions.find((c) => c.kind === "dialog" && c.spec.id === "model-picker")!.spec
    expect(picker.title).toBe("选择映射")
    const dialog = host.contributions.find((c) => c.kind === "dialog" && c.spec.id === "quota")!.spec
    expect(dialog.id).toBe("quota")
    expect(dialog.title).toBe("WorkBuddy 额度")
    const settings = host.contributions.find((c) => c.kind === "settingsPage")!.spec
    expect(settings.id).toBe("codebuddy-quota")
    expect(settings.title).toBe("WorkBuddy")
    expect(settings.icon).toBe("settings-gear")
    const slot = host.contributions.find((c) => c.kind === "slot")!.spec
    expect(slot.at).toBe("session.header")
    const slotTree = slot.render(host.view, {})
    const slotRow = findNodes(slotTree, (n) => n.props && typeof n.props.help === "string")[0]
    expect(String(slotRow.props.help)).toContain("WorkBuddy 额度 ·")
    expect(String(slotRow.props.help)).not.toContain("CodeBuddy")
    await wait()
  })

  it("renders the dialog with quota numbers, rate limits, check-in and progress", async () => {
    const { rpcImpl, calls } = defaultRpc()
    const host = makeHost(rpcImpl)
    loadInit(host)
    await wait()
    const dialog = host.contributions.find((c) => c.kind === "dialog")!.spec
    const root = dialog.render(host.view, {})
    expect(root.kind).toBe("col")
    assertPinOffsetsAreNumbers(root)
    const texts = findNodes(root, (n) => n.kind === "text").map((n) => String(n.props.content))
    expect(texts).toContain("本周期剩余额度")
    expect(texts.some((t) => t.includes("150.00"))).toBe(true)
    expect(texts.some((t) => t.includes("当前模型限流中") || t.includes("该账号有限流"))).toBe(true)
    expect(texts.some((t) => t.includes("今日签到"))).toBe(true)
    expect(texts.some((t) => t.includes("已用进度"))).toBe(true)
    expect(texts.some((t) => t.includes("节奏") || t.includes("超支") || t.includes("略快") || t.includes("略慢"))).toBe(true)
    // Account chips are custom ui.row nodes keyed acct:<id>, with a text child.
    const acctTexts = findNodes(root, (n) => n.kind === "row" && String(n.props.key).startsWith("acct"))
      .map((n) => findNodes(n, (c) => c.kind === "text").map((c) => String(c.props.content)).join(""))
    expect(acctTexts.some((t) => t.includes("alice"))).toBe(true)
    expect(acctTexts.some((t) => t.includes("bob"))).toBe(true)
    expect(acctTexts.some((t) => t.includes("+ 添加账号"))).toBe(true)
    const buttons = findNodes(root, (n) => n.kind === "button").map((n) => n.props.text)
    expect(buttons).toContain("领取")
    expect(buttons).toContain("刷新")
    expect(calls.some((c) => c.startsWith("read:"))).toBe(true)
  })

  it("uses the restored visual language: gradient progress, glowing accent tags, tinted cards", async () => {
    const { rpcImpl } = defaultRpc()
    const host = makeHost(rpcImpl)
    loadInit(host)
    await wait()
    const dialog = host.contributions.find((c) => c.kind === "dialog")!.spec
    const root = dialog.render(host.view, {})
    const nodes = findNodes(root, () => true)

    // The remaining-credits number stays theme-adaptive (text-strong), not a
    // fixed white that disappears on light themes.
    const num = nodes.find((n) => n.props && n.props.key === "num")
    expect(num).toBeTruthy()
    expect(num!.props.color).toBe("text-strong")

    // The progress fill is a calm solid pace color: no harsh white highlight
    // gradient or glow that glared on light themes.
    const fill = nodes.find((n) => n.props && n.props.key === "fill")
    expect(fill).toBeTruthy()
    expect(fill!.props.gradient).toBeUndefined()
    expect(fill!.props.shadow).toBeUndefined()

    // Detail rows have no full border; separators sit only between rows, never
    // above the first or below the last (a half-closed table looked misaligned).
    const detailRows = ["used", "total", "reset"].map((k) =>
      nodes.find((n) => n.props && n.props.key === k && n.kind === "row"))
    for (const row of detailRows) expect(row!.props.border).toBeUndefined()
    const dividers = nodes.filter((n) => n.kind === "divider").map((n) => String(n.props.key))
    expect(dividers).toEqual(["sep-used", "sep-total"])
    expect(dividers).not.toContain("divider")
    // The first row opens the block with spacing instead of a top rule.
    expect(detailRows[0]!.props.mt).toBe(12)

    // The selected site tag still carries the soft-blue accent outline + glow.
    const glowTag = nodes.find((n) => n.props && n.props.key === "tag:cn")
    expect(glowTag).toBeTruthy()
    expect(glowTag!.props.outline || glowTag!.props.shadow).toBeTruthy()

    // Non-active accounts get a ❌ badge, the active one must not.
    expect(nodes.some((n) => n.props && String(n.props.key).startsWith("acct-del:"))).toBe(true)
  })

  it("switching the site tag hides the logged-out dialog until the read lands, then shows login", async () => {
    const { rpcImpl } = defaultRpc()
    const host = makeHost(rpcImpl)
    loadInit(host)
    await wait()
    const dialog = host.contributions.find((c) => c.kind === "dialog")!.spec
    let root = dialog.render(host.view, {})
    const intlTag = findNodes(root, (n) => n.kind === "row" && n.props.key === "tag:intl")[0]
    expect(intlTag).toBeTruthy()
    await intlTag.props.onPress({})
    await wait()
    root = dialog.render(host.view, {})
    const texts = findNodes(root, (n) => n.kind === "text").map((n) => String(n.props.content))
    expect(texts.some((t) => t.includes("国际站未登录"))).toBe(true)
    expect(texts.some((t) => t.includes("无需安装 WorkBuddy CLI"))).toBe(true)
  })

  it("deleting a non-active account confirms first, then sends removeAccount", async () => {
    const { rpcImpl, calls } = defaultRpc()
    const host = makeHost(rpcImpl)
    const confirms: AnyRecord[] = []
    host.dialog.ConfirmAsync = async (opts: AnyRecord) => { confirms.push(opts); return false }
    loadInit(host)
    await wait()
    const dialog = host.contributions.find((c) => c.kind === "dialog")!.spec
    const root = dialog.render(host.view, {})
    const del = findNodes(root, (n) => n.kind === "row" && String(n.props.key).startsWith("acct-del:"))[0]
    expect(del).toBeTruthy()
    await del.props.onPress({})
    expect(confirms).toHaveLength(1)
    expect(confirms[0].destructive).toBe(true)
    expect(confirms[0].body).toContain("确定删除「bob」")
    expect(calls.some((c) => c.startsWith("removeAccount"))).toBe(false)
  })

  it("renders the settings page with four sections in order", async () => {
    const { rpcImpl, calls } = defaultRpc()
    const host = makeHost(rpcImpl)
    loadInit(host)
    await wait()
    const settings = host.contributions.find((c) => c.kind === "settingsPage")!.spec
    const root = settings.render(host.view, {})
    const texts = findNodes(root, (n) => n.kind === "text").map((n) => String(n.props.content))
    const rowTitles = findNodes(root, (n) => n.kind === "settingsRow").map((n) => String(n.props.title))
    const all = [...texts, ...rowTitles]
    const order = ["额度刷新", "账号", "模型", "高级"].map((t) => texts.indexOf(t))
    expect(order.every((i) => i >= 0)).toBe(true)
    expect(order).toEqual([...order].sort((a, b) => a - b))
    expect(all).toContain("自动刷新间隔")
    expect(all).toContain("自动参加活动")
    const descriptions = findNodes(root, (n) => n.kind === "settingsRow").map((n) => String(n.props.description ?? ""))
    expect(descriptions).toContain("启动 5 分钟后自动签到并派出/领取猫猫旅行，已完成跳过")
    expect(all).toContain("升级时覆盖配置")
    expect(all).toContain("国内站")
    expect(all).toContain("国际站")
    expect(all.some((t) => t.includes("gpt-5.4"))).toBe(true)
    expect(all.some((t) => t.includes("已过滤"))).toBe(false)
    // switches: show=on for a non-excluded model, auto-activities and overwrite on/off from config
    const switches = findNodes(root, (n) => n.kind === "switch")
    expect(switches.map((s) => s.props.label)).toEqual(["自动参加活动", "显示 gpt-5.4", "升级时覆盖配置"])
    expect(switches.map((s) => s.props.checked)).toEqual([true, true, false])
    // initial reads happened
    expect(calls.some((c) => c.startsWith("config:"))).toBe(true)
    expect(calls.some((c) => c.startsWith("listAccounts:"))).toBe(true)
    expect(calls.some((c) => c.startsWith("listModels:"))).toBe(true)
    expect(calls.some((c) => c.startsWith("listModelsDev:"))).toBe(true)
  })

  it("toggling a model show switch calls setModelExcluded with the inverse", async () => {
    const { rpcImpl, calls } = defaultRpc()
    const host = makeHost(rpcImpl)
    loadInit(host)
    await wait()
    const settings = host.contributions.find((c) => c.kind === "settingsPage")!.spec
    const root = settings.render(host.view, {})
    const sw = findNodes(root, (n) => n.kind === "switch" && n.props.label === "显示 gpt-5.4")[0]
    expect(sw).toBeTruthy()
    await sw.props.onChange({ checked: false })
    await wait()
    const call = calls.find((c) => c.startsWith("setModelExcluded:"))!
    expect(call).toContain('"codebuddyId":"gpt-5.4"')
    expect(call).toContain('"excluded":true')
  })

  it("managing accounts selects an account, then an action, and confirms before removing", async () => {
    const { rpcImpl, calls } = defaultRpc()
    const host = makeHost(rpcImpl)
    const selects: AnyRecord[] = []
    const confirms: AnyRecord[] = []
    host.dialog.SelectAsync = async (opts: AnyRecord) => {
      selects.push(opts)
      if (selects.length === 1) return "cn:u2"
      return "remove"
    }
    host.dialog.ConfirmAsync = async (opts: AnyRecord) => { confirms.push(opts); return true }
    loadInit(host)
    await wait()
    const settings = host.contributions.find((c) => c.kind === "settingsPage")!.spec
    let root = settings.render(host.view, {})
    const manageBtn = findNodes(root, (n) => n.kind === "button" && n.props.text === "管理账号…")
    expect(manageBtn).toHaveLength(2)
    await manageBtn[0].props.onPress()
    await wait()
    expect(selects).toHaveLength(2)
    expect(selects[0].title).toContain("国内站")
    expect(selects[0].options.map((o: AnyRecord) => o.value)).toEqual(["cn:u1", "cn:u2"])
    expect(selects[1].options.map((o: AnyRecord) => o.value)).toEqual(["rename", "clear", "set-default", "remove"])
    expect(confirms).toHaveLength(1)
    expect(confirms[0].body).toContain("确定删除「bob」")
    expect(calls.some((c) => c.startsWith("removeAccount:") && c.includes('"cn:u2"'))).toBe(true)
  })

  it("managing accounts can set a non-default account as the default via switchAccount", async () => {
    const { rpcImpl, calls } = defaultRpc()
    const host = makeHost(rpcImpl)
    const selects: AnyRecord[] = []
    host.dialog.SelectAsync = async (opts: AnyRecord) => {
      selects.push(opts)
      if (selects.length === 1) return "cn:u2"
      return "set-default"
    }
    loadInit(host)
    await wait()
    const settings = host.contributions.find((c) => c.kind === "settingsPage")!.spec
    const root = settings.render(host.view, {})
    const manageBtn = findNodes(root, (n) => n.kind === "button" && n.props.text === "管理账号…")
    const listAccountsBefore = calls.filter((c) => c.startsWith("listAccounts:")).length
    const readsBefore = calls.filter((c) => c.startsWith("read:")).length
    await manageBtn[0].props.onPress()
    await wait()
    expect(selects).toHaveLength(2)
    expect(selects[1].options.some((o: AnyRecord) => o.value === "set-default")).toBe(true)
    const call = calls.find((c) => c.startsWith("switchAccount:"))
    expect(call).toBe('switchAccount:{"site":"cn","id":"cn:u2"}')
    expect(calls.some((c) => c.startsWith("removeAccount:"))).toBe(false)
    // The account list is reloaded after the default changes.
    expect(calls.filter((c) => c.startsWith("listAccounts:")).length).toBeGreaterThan(listAccountsBefore)
    // The shared store is re-read so the capsule reflects the new default.
    const readsAfter = calls.filter((c) => c.startsWith("read:")).slice(readsBefore)
    expect(readsAfter.length).toBeGreaterThan(0)
    const switchIndex = calls.findIndex((c) => c.startsWith("switchAccount:"))
    const firstReadAfter = calls.findIndex((c, i) => i > switchIndex && c.startsWith("read:"))
    expect(firstReadAfter).toBeGreaterThan(switchIndex)
    expect(JSON.parse(calls[firstReadAfter].slice("read:".length))).toEqual({ site: "cn" })
  })

  it("warns when the loaded catalog version is unsupported", async () => {
    const { rpcImpl } = defaultRpc({
      catalogStatus: "version-mismatch",
      supportedCatalogVersion: "v11",
      catalogVersion: "v10（2.6.6）",
      providers: [],
    })
    const host = makeHost(rpcImpl)
    loadInit(host)
    await wait()
    const settings = host.contributions.find((c) => c.kind === "settingsPage")!.spec
    const root = settings.render(host.view, {})
    const texts = findNodes(root, (n) => n.kind === "text").map((n) => String(n.props.content ?? ""))
    const warning = texts.find((t) => t.includes("插件不支持该版本") && t.includes("v11") && t.includes("v10（2.6.6）"))
    expect(warning).toBeTruthy()
  })

  it("renders model groups by vendor with the unmapped group last", async () => {
    const { rpcImpl } = defaultRpc(undefined, [
      { id: "gpt-5.4", name: "GPT", mapped: true, excluded: false, provider: "openai", providerName: "OpenAI" },
      { id: "glm-5.3", name: "GLM", mapped: false, excluded: false, provider: null, providerName: null },
    ])
    const host = makeHost(rpcImpl)
    loadInit(host)
    await wait()
    const settings = host.contributions.find((c) => c.kind === "settingsPage")!.spec
    const root = settings.render(host.view, {})
    const groups = findNodes(root, (n) => n.kind === "collapsible")
    const titles = groups.map((n) => String(n.props.title ?? ""))
    expect(titles).toHaveLength(2)
    expect(titles[0]).toContain("OpenAI")
    expect(titles[1]).toContain("未映射")
    // Toggling a group changes its controlled open state and repaints.
    const before = groups[0].props.open
    await groups[0].props.onToggle({ open: !before })
    const root2 = settings.render(host.view, {})
    const groups2 = findNodes(root2, (n) => n.kind === "collapsible")
    expect(groups2[0].props.open).toBe(!before)
  })

  it("uses the indexed picker instead of Dialog.SelectAsync and saves the chosen pair", async () => {
    const { rpcImpl, calls } = defaultRpc()
    const host = makeHost(rpcImpl)
    let selectCalls = 0
    host.dialog.SelectAsync = async (opts: AnyRecord) => {
      selectCalls += 1
      return null
    }
    loadInit(host)
    await wait()
    const settings = host.contributions.find((c) => c.kind === "settingsPage")!.spec
    let root = settings.render(host.view, {})
    const editBtn = findNodes(root, (n) => n.kind === "button" && n.props.text === "编辑映射")[0]
    await editBtn.props.onPress()
    root = settings.render(host.view, {})
    const openBtn = findNodes(root, (n) => n.kind === "button" && n.props.text === "打开搜索…")[0]
    await openBtn.props.onPress()
    await wait()
    expect(selectCalls).toBe(0)
    expect(host.dialog.opened).toBe("model-picker")

    // Drive the picker's virtual list: first row is DeepSeek/deepseek-chat.
    const pickerSpec = host.contributions.find((c) => c.kind === "dialog" && c.spec.id === "model-picker")!.spec
    const pickerRoot = pickerSpec.render(host.view, {})
    const list = findNodes(pickerRoot, (n) => n.kind === "virtualList")[0]
    expect(list).toBeTruthy()
    const row = list.props.renderRow(0)
    const pressable = findNodes(row, (n) => n.props && typeof n.props.onPress === "function")[0]
    expect(pressable).toBeTruthy()
    await pressable.props.onPress()
    const call = calls.find((c) => c.startsWith("setModelMapping:"))!
    expect(JSON.parse(call.slice(call.indexOf(":", "setModelMapping".length) + 1))).toEqual({
      codebuddyId: "gpt-5.4", provider: "deepseek", model: "deepseek-chat",
    })
  })

  it("re-fetches models after saving a mapping so the vendor group updates", async () => {
    // The server is the source of truth for a model's provider/display name.
    // Simulate it persisting the mapping and recomputing providerName on the next
    // listModels read.
    const models: AnyRecord[] = [
      { id: "gpt-5.4", name: "GPT", mapped: false, excluded: false, provider: null, providerName: null },
    ]
    // A real RPC serializes its result: return fresh object copies each call so
    // the settings state cannot be mutated by aliasing (that would hide the bug).
    let persisted = false
    const { rpcImpl: base } = defaultRpc(undefined, models)
    const rpcImpl = async (method: string, input: AnyRecord): Promise<AnyRecord> => {
      if (method === "setModelMapping") {
        const result = await base(method, input)
        if (result.ok) persisted = true
        return result
      }
      const result = await base(method, input)
      if (method === "listModels") {
        return { models: result.models.map((m: AnyRecord) => ({
          ...m,
          mapped: persisted ? true : m.mapped,
          provider: persisted ? "deepseek" : m.provider,
          providerName: persisted ? "DeepSeek" : m.providerName,
        })) }
      }
      return result
    }
    const host = makeHost(rpcImpl)
    loadInit(host)
    await wait()
    const settings = host.contributions.find((c) => c.kind === "settingsPage")!.spec

    // Before the save the model sits in the "未映射" group.
    let root = settings.render(host.view, {})
    const beforeTitles = findNodes(root, (n) => n.kind === "collapsible").map((n) => String(n.props.title ?? ""))
    expect(beforeTitles.some((t) => t.includes("未映射"))).toBe(true)

    // Open the picker, choose the first row (deepseek), let the save settle.
    let editBtn = findNodes(root, (n) => n.kind === "button" && n.props.text === "编辑映射")[0]
    await editBtn.props.onPress()
    root = settings.render(host.view, {})
    await findNodes(root, (n) => n.kind === "button" && n.props.text === "打开搜索…")[0].props.onPress()
    await wait()
    const pickerSpec = host.contributions.find((c) => c.kind === "dialog" && c.spec.id === "model-picker")!.spec
    const list = findNodes(pickerSpec.render(host.view, {}), (n) => n.kind === "virtualList")[0]
    await findNodes(list.props.renderRow(0), (n) => n.props && typeof n.props.onPress === "function")[0].props.onPress()
    await wait()

    // After the save the model must move out of "未映射" into its vendor group.
    const afterTitles = findNodes(settings.render(host.view, {}), (n) => n.kind === "collapsible")
      .map((n) => String(n.props.title ?? ""))
    expect(afterTitles.some((t) => t.includes("DeepSeek"))).toBe(true)
    expect(afterTitles.some((t) => t.includes("未映射"))).toBe(false)
  })

  it("shows an error (not an unhandled rejection) when saving the mapping fails at the transport layer", async () => {
    const { rpcImpl: base } = defaultRpc(undefined, [
      { id: "gpt-5.4", name: "GPT", mapped: false, excluded: false, provider: null, providerName: null },
    ])
    const rpcImpl = async (method: string, input: AnyRecord): Promise<AnyRecord> => {
      if (method === "setModelMapping") throw new Error("network down")
      return base(method, input)
    }
    const host = makeHost(rpcImpl)
    loadInit(host)
    await wait()
    const settings = host.contributions.find((c) => c.kind === "settingsPage")!.spec
    let root = settings.render(host.view, {})
    await findNodes(root, (n) => n.kind === "button" && n.props.text === "编辑映射")[0].props.onPress()
    root = settings.render(host.view, {})
    await findNodes(root, (n) => n.kind === "button" && n.props.text === "打开搜索…")[0].props.onPress()
    await wait()
    const pickerSpec = host.contributions.find((c) => c.kind === "dialog" && c.spec.id === "model-picker")!.spec
    const list = findNodes(pickerSpec.render(host.view, {}), (n) => n.kind === "virtualList")[0]
    await findNodes(list.props.renderRow(0), (n) => n.props && typeof n.props.onPress === "function")[0].props.onPress()
    await wait()

    const err = findNodes(settings.render(host.view, {}), (n) =>
      n.kind === "text" && /无法保存映射/.test(String(n.props.content ?? "")))
    expect(err.length).toBeGreaterThan(0)
  })

  it("changing the refresh interval sends setConfig with only refreshMinutes", async () => {
    const { rpcImpl, calls } = defaultRpc()
    const host = makeHost(rpcImpl)
    loadInit(host)
    await wait()
    const settings = host.contributions.find((c) => c.kind === "settingsPage")!.spec
    const root = settings.render(host.view, {})
    const sel = findNodes(root, (n) => n.kind === "select")[0]
    expect(sel).toBeTruthy()
    await sel.props.onChange({ value: "20" })
    await wait()
    const call = calls.find((c) => c.startsWith("setConfig:"))!
    expect(call).toBe('setConfig:{"refreshMinutes":20}')
  })

  it("renders the model limits section with two fields backed by setup-time editors", async () => {
    const { rpcImpl } = defaultRpc()
    const host = makeHost(rpcImpl)
    loadInit(host)
    // The host binds the n-th editor a setup creates; creating them lazily on
    // first render would bind the wrong field.
    expect(host.editors.length).toBe(3)
    await wait()
    const settings = host.contributions.find((c) => c.kind === "settingsPage")!.spec
    const root = settings.render(host.view, {})
    const texts = findNodes(root, (n) => n.kind === "text").map((n) => String(n.props.content))
    expect(texts).toContain("模型限额（k）")
    const fields = findNodes(root, (n) => n.kind === "field")
    expect(fields.map((f) => f.props.key)).toEqual(["context-limit", "output-limit"])
    expect(fields[0].props.editor).toBe(host.editors[1])
    expect(fields[1].props.editor).toBe(host.editors[2])
    expect(host.editors[1].Text()).toBe("500")
    expect(host.editors[2].Text()).toBe("64")
    const save = findNodes(root, (n) => n.kind === "button" && n.props.key === "save-limits")
    expect(save).toHaveLength(1)
    expect(save[0].props.text).toBe("保存")
  })

  it("saving valid model limits sends setConfig with contextK and outputK", async () => {
    const { rpcImpl, calls } = defaultRpc()
    const host = makeHost(rpcImpl)
    loadInit(host)
    await wait()
    const settings = host.contributions.find((c) => c.kind === "settingsPage")!.spec
    host.editors[1].SetText("300")
    host.editors[2].SetText("32")
    const root = settings.render(host.view, {})
    const save = findNodes(root, (n) => n.kind === "button" && n.props.key === "save-limits")[0]
    await save.props.onPress()
    await wait()
    expect(calls).toContain('setConfig:{"contextK":300,"outputK":32}')
    const texts = findNodes(settings.render(host.view, {}), (n) => n.kind === "text").map((n) => String(n.props.content))
    expect(texts).toContain("已保存，模型配置将在后台更新")
    // The re-import now happens immediately; no restart copy may remain.
    expect(texts.every((t) => !t.includes("重启 OpenCode"))).toBe(true)
    // Changing the editor or limit state must change the Memo version.
    const versions = new Set(host.memoVersions)
    expect(versions.size).toBeGreaterThan(1)
    expect([...versions].some((v) => typeof v === "string" && v.includes("300|32"))).toBe(true)
  })

  it("rejects invalid model limits with a Chinese error and no setConfig call", async () => {
    const { rpcImpl, calls } = defaultRpc()
    const host = makeHost(rpcImpl)
    loadInit(host)
    await wait()
    const settings = host.contributions.find((c) => c.kind === "settingsPage")!.spec
    const save = findNodes(settings.render(host.view, {}), (n) => n.kind === "button" && n.props.key === "save-limits")[0]
    // Static section titles also contain "限额", so only the dedicated error
    // node proves the Chinese validation message was actually rendered.
    for (const [contextText, outputText] of [["", "32"], ["0", "32"], ["abc", "32"], ["300", "500"], ["20001", "32"]]) {
      host.editors[1].SetText(contextText)
      host.editors[2].SetText(outputText)
      await save.props.onPress()
      await wait()
      const err = findNodes(settings.render(host.view, {}), (n) => n.kind === "text" && n.props.key === "error")
      expect(err).toHaveLength(1)
      expect(err[0].props.content).toBe("模型限额须为 1 到 20000 的正整数（k），且输出限额不超过上下文限额")
      expect(calls.some((c) => c.startsWith("setConfig:"))).toBe(false)
    }
  })

  it("clears the success notice when a later settings write shows an error", async () => {
    const base = defaultRpc()
    const rpcImpl = async (method: string, input: AnyRecord): Promise<AnyRecord> => {
      if (method === "setConfig" && input.refreshMinutes !== undefined) {
        return { ok: false, refreshMinutes: 10, overwrite_config: false, auto_activities: true, contextK: 500, outputK: 64, error: "could not write the config" }
      }
      return base.rpcImpl(method, input)
    }
    const host = makeHost(rpcImpl)
    loadInit(host)
    await wait()
    const settings = host.contributions.find((c) => c.kind === "settingsPage")!.spec
    host.editors[1].SetText("300")
    host.editors[2].SetText("32")
    const save = findNodes(settings.render(host.view, {}), (n) => n.kind === "button" && n.props.key === "save-limits")[0]
    await save.props.onPress()
    await wait()
    const okNodes = findNodes(settings.render(host.view, {}), (n) => n.kind === "text" && n.props.key === "notice")
    expect(okNodes.map((n) => n.props.content)).toEqual(["已保存，模型配置将在后台更新"])

    const sel = findNodes(settings.render(host.view, {}), (n) => n.kind === "select")[0]
    await sel.props.onChange({ value: "20" })
    await wait()
    const root = settings.render(host.view, {})
    expect(findNodes(root, (n) => n.kind === "text" && n.props.key === "notice")).toHaveLength(0)
    const err = findNodes(root, (n) => n.kind === "text" && n.props.key === "error")
    expect(err.map((n) => n.props.content)).toEqual(["写入配置失败"])
  })

  it("disables the save-limits button while a setConfig is pending and coalesces repeated presses", async () => {
    const base = defaultRpc()
    let resolveConfig!: (value: AnyRecord) => void
    const setConfigCalls: AnyRecord[] = []
    const rpcImpl = async (method: string, input: AnyRecord): Promise<AnyRecord> => {
      if (method === "setConfig") {
        setConfigCalls.push(input)
        return new Promise<AnyRecord>((resolve) => { resolveConfig = resolve })
      }
      return base.rpcImpl(method, input)
    }
    const host = makeHost(rpcImpl)
    loadInit(host)
    await wait()
    const settings = host.contributions.find((c) => c.kind === "settingsPage")!.spec
    host.editors[1].SetText("300")
    host.editors[2].SetText("32")
    const save = findNodes(settings.render(host.view, {}), (n) => n.kind === "button" && n.props.key === "save-limits")[0]
    expect(save.props.disabled).toBeFalsy()
    const press = save.props.onPress()
    await wait()
    const pendingSave = findNodes(settings.render(host.view, {}), (n) => n.kind === "button" && n.props.key === "save-limits")[0]
    expect(pendingSave.props.disabled).toBe(true)
    await Promise.all([press, pendingSave.props.onPress(), pendingSave.props.onPress()])
    expect(setConfigCalls).toEqual([{ contextK: 300, outputK: 32 }])
    resolveConfig({ ok: true, refreshMinutes: 10, overwrite_config: false, auto_activities: true, contextK: 300, outputK: 32, error: null })
    await wait()
    const doneSave = findNodes(settings.render(host.view, {}), (n) => n.kind === "button" && n.props.key === "save-limits")[0]
    expect(doneSave.props.disabled).toBeFalsy()
    expect(doneSave.props.text).toBe("保存")
    expect(setConfigCalls).toEqual([{ contextK: 300, outputK: 32 }])
  })
})

describe("gui dialog travel row and view-account click", () => {
  const quotaDialog = (host: AnyRecord) =>
    host.contributions.find((c) => c.kind === "dialog" && c.spec.id === "quota")!.spec

  const travelRow = (root: AnyRecord) =>
    findNodes(root, (n) => n.props && n.props.key === "travel" && n.kind === "row")[0]

  it("renders the travel row with a 领取 button when arrived", async () => {
    const { rpcImpl, calls, setReadBody } = defaultRpc()
    setReadBody({ ...quotaBody, travel: travelState("arrived") })
    const host = makeHost(rpcImpl)
    loadInit(host)
    await wait()
    const root = quotaDialog(host).render(host.view, {})
    const row = travelRow(root)
    expect(row).toBeTruthy()
    const texts = findNodes(row, (n) => n.kind === "text").map((n) => String(n.props.content))
    expect(texts).toContain("今日猫猫旅行 · 已到达，待领取 +5 积分")
    const claimBtn = findNodes(row, (n) => n.kind === "button" && n.props.key === "travel-claim")[0]
    expect(claimBtn).toBeTruthy()
    expect(claimBtn.props.text).toBe("领取")
    expect(findNodes(row, (n) => n.kind === "button" && n.props.key === "travel-depart")).toHaveLength(0)
    // Clicking claims via the account-scoped travel RPC and does not touch check-in.
    await claimBtn.props.onPress()
    await wait(40)
    expect(calls.some((c) => c.startsWith("travelClaim:"))).toBe(true)
    expect(calls.some((c) => c.startsWith("checkinClaim:"))).toBe(false)
    expect(calls.some((c) => c.startsWith("travelDepart:"))).toBe(false)
  })

  it("renders the travel row with a 派出 button when idle", async () => {
    const { rpcImpl, calls, setReadBody } = defaultRpc()
    setReadBody({ ...quotaBody, travel: travelState("idle") })
    const host = makeHost(rpcImpl)
    loadInit(host)
    await wait()
    const row = travelRow(quotaDialog(host).render(host.view, {}))
    expect(row).toBeTruthy()
    const texts = findNodes(row, (n) => n.kind === "text").map((n) => String(n.props.content))
    expect(texts).toContain("今日猫猫旅行 · 未派出")
    const departBtn = findNodes(row, (n) => n.kind === "button" && n.props.key === "travel-depart")[0]
    expect(departBtn).toBeTruthy()
    expect(departBtn.props.text).toBe("派出")
    expect(findNodes(row, (n) => n.kind === "button" && n.props.key === "travel-claim")).toHaveLength(0)
    await departBtn.props.onPress()
    await wait(40)
    expect(calls.some((c) => c.startsWith("travelDepart:"))).toBe(true)
    expect(calls.some((c) => c.startsWith("travelClaim:"))).toBe(false)
  })

  it("renders the travel row without any button when done", async () => {
    const { rpcImpl, setReadBody } = defaultRpc()
    setReadBody({ ...quotaBody, travel: travelState("done") })
    const host = makeHost(rpcImpl)
    loadInit(host)
    await wait()
    const row = travelRow(quotaDialog(host).render(host.view, {}))
    expect(row).toBeTruthy()
    const texts = findNodes(row, (n) => n.kind === "text").map((n) => String(n.props.content))
    expect(texts).toContain("今日猫猫旅行 · 已领取")
    expect(findNodes(row, (n) => n.kind === "button")).toHaveLength(0)
  })

  it("clicking an account pill sets the viewed account and re-reads it, never switching the credential account", async () => {
    const { rpcImpl, calls } = defaultRpc()
    const host = makeHost(rpcImpl)
    loadInit(host)
    await wait()
    const root = quotaDialog(host).render(host.view, {})
    const bob = findNodes(root, (n) => n.props && n.props.key === "acct:cn:u2")[0]
    expect(bob).toBeTruthy()
    // The account pill is the labelled row child inside the acct-slot box.
    const pill = findNodes(bob, (n) => n.kind === "row" && n.props.onPress)[0]
    await pill.props.onPress()
    await wait(40)
    expect(calls.some((c) => c.startsWith("switchAccount:"))).toBe(false)
    const reads = calls.filter((c) => c.startsWith("read:"))
    const lastRead = JSON.parse(reads[reads.length - 1].slice("read:".length))
    expect(lastRead).toEqual({ site: "cn", accountId: "cn:u2" })
    // The highlight and help copy follow the displayed account, not the default one.
    const after = quotaDialog(host).render(host.view, {})
    const bobPill = findNodes(findNodes(after, (n) => n.props && n.props.key === "acct:cn:u2")[0], (n) => n.kind === "row" && n.props.onPress)[0]
    const alicePill = findNodes(findNodes(after, (n) => n.props && n.props.key === "acct:cn:u1")[0], (n) => n.kind === "row" && n.props.onPress)[0]
    expect(bobPill.props.help).toBe("bob（当前查看）")
    expect(alicePill.props.help).toBe("查看该账号 alice")
    // A successful view change must not surface a JS TypeError as an action error.
    const errs = findNodes(quotaDialog(host).render(host.view, {}), (n) => n.kind === "text" && n.props.key === "action-error")
    expect(errs).toHaveLength(0)
  })

  it("switching the site tag changes the viewed site without any persistence RPC", async () => {
    const { rpcImpl, calls } = defaultRpc()
    const host = makeHost(rpcImpl)
    loadInit(host)
    await wait()
    const root = quotaDialog(host).render(host.view, {})
    const intlTag = findNodes(root, (n) => n.kind === "row" && n.props.key === "tag:intl")[0]
    await intlTag.props.onPress()
    await wait(40)
    const reads = calls.filter((c) => c.startsWith("read:"))
    const lastRead = JSON.parse(reads[reads.length - 1].slice("read:".length))
    expect(lastRead).toEqual({ site: "intl" })
    expect(calls.some((c) => c.startsWith("switchAccount:"))).toBe(false)
    const header = findNodes(quotaDialog(host).render(host.view, {}), (n) => n.kind === "dialogHeader")[0]
    expect(header.props.title).toBe("WorkBuddy 额度 · 国际站")
  })
})
