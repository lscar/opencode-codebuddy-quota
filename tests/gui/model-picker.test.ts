import { describe, expect, it } from "bun:test"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
const picker = require("../../gui/model-picker.js") as Record<string, any>

function findNodes(root: any, pred: (n: any) => boolean, out: any[] = []): any[] {
  if (!root || typeof root !== "object") return out
  if (pred(root)) out.push(root)
  for (const child of root.children || []) if (child && typeof child === "object") findNodes(child, pred, out)
  return out
}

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

describe("registerModelPicker", () => {
  function fakeHost() {
    const node = (kind: string, props: any, children: any[] = []) => ({ kind, props, children })
    const ui: any = {
      col: (p: any, c: any[]) => node("col", p, c),
      row: (p: any, c: any[]) => node("row", p, c),
      box: (p: any) => node("box", p),
      text: (content: any, p: any) => node("text", { content, ...p }),
      dialogHeader: (p: any) => node("dialogHeader", p),
      // The real host contract has ui.field, never ui.textInput.
      field: (p: any) => node("field", p),
      virtualList: (p: any) => node("virtualList", p),
    }
    let opened = false
    const dialog = {
      Open: () => { opened = true },
      Close: () => { opened = false },
      isOpen: () => opened,
    }
    let spec: any
    const editor = {
      text: "",
      focused: false,
      focusCalls: 0,
      Text() { return this.text },
      SetText(v: string) { this.text = v },
      Focus() { this.focusCalls += 1; this.focused = true },
      Blur() { this.focused = false },
      Version() { return 0 },
      Changed: { Connect: () => ({ Disconnect() {} }) },
    }
    let changedCb: (() => void) | null = null
    editor.Changed = { Connect: (cb: () => void) => { changedCb = cb; return { Disconnect() {} } } }
    let createEditorCalls = 0
    const ctx = {
      CreateEditor: () => { createEditorCalls += 1; return editor },
      AddDialog: (s: any) => { spec = s },
    }
    return {
      ui, dialog, ctx, spec: () => spec, editor,
      createEditorCalls: () => createEditorCalls,
      fireChanged: () => { if (changedCb) changedCb() },
    }
  }

  it("creates the editor at setup and focuses it when the dialog opens", async () => {
    const host = fakeHost()
    const rpc = async () => ({ catalogStatus: "ok", providers })
    const controller = picker.registerModelPicker(host.ctx, {
      ui: host.ui, Dialog: host.dialog, rpc, repaint: () => {},
    })
    // The editor must be created once, at registration time (setup), not lazily:
    // the host binds a field to the editor by creation order.
    expect(host.createEditorCalls()).toBe(1)
    controller.open({ codebuddyId: "gpt-5.4", onPick: () => {} })
    // Opening should move keyboard focus into the search field so typing works.
    expect(host.editor.focusCalls).toBeGreaterThan(0)

    const view = { Memo: (_k: string, _v: any, build: () => any) => build() }
    const tree = host.spec().render(view)
    const field = findNodes(tree, (n: any) => n.kind === "field")[0]
    // Styling: a full-width search field with a magnifier icon and a clear button.
    expect(field.props.w).toBe("full")
    expect(field.props.icon).toBe("search")
    expect(field.props.clearable).toBe(true)
    expect(field.props.editor).toBe(host.editor)
  })

  it("renders from cached results and never re-reads the editor inside render", async () => {
    const host = fakeHost()
    const bigProviders = Array.from({ length: 332 }, (_, p) => ({
      id: `provider-${p}`,
      name: `Provider ${p}`,
      models: Array.from({ length: 34 }, (_, m) => ({ id: `model-${p}-${m}`, name: `Model ${p} ${m}` })),
    }))
    const rpc = async () => ({ catalogStatus: "ok", providers: bigProviders })
    const controller = picker.registerModelPicker(host.ctx, {
      ui: host.ui, Dialog: host.dialog, rpc, repaint: () => {},
    })
    controller.open({ codebuddyId: "m", onPick: () => {} })
    await Promise.resolve()
    await Promise.resolve()

    const view = { Memo: (_k: string, _v: any, build: () => any) => build() }
    const tree = host.spec().render(view)
    const list = findNodes(tree, (n: any) => n.kind === "virtualList")[0]
    expect(list.props.count).toBe(11288)

    // The 250ms watchdog fires when render does unbounded work. Render must use the
    // cached results snapshot, so reading the live editor text during render would
    // mean it is recomputing the whole search ~31 times per frame. Make Text() throw
    // to prove render does not touch it.
    let renderTriedEditor = false
    const originalText = host.editor.Text
    host.editor.Text = function () {
      renderTriedEditor = true
      return originalText.call(this)
    }
    for (let i = 0; i < 5; i++) host.spec().render(view)
    expect(renderTriedEditor).toBe(false)
  })

  it("recomputes results once per keystroke via the editor Changed signal", async () => {
    const host = fakeHost()
    const rpc = async () => ({ catalogStatus: "ok", providers })
    const controller = picker.registerModelPicker(host.ctx, {
      ui: host.ui, Dialog: host.dialog, rpc, repaint: () => {},
    })
    controller.open({ codebuddyId: "m", onPick: () => {} })
    await Promise.resolve()
    await Promise.resolve()

    const view = { Memo: (_k: string, _v: any, build: () => any) => build() }
    const before = findNodes(host.spec().render(view), (n: any) => n.kind === "virtualList")[0].props.count
    // Simulate typing "gpt" into the editor, then the Changed signal firing once.
    host.editor.SetText("gpt")
    host.fireChanged()
    const after = findNodes(host.spec().render(view), (n: any) => n.kind === "virtualList")[0].props.count
    expect(before).toBe(4)
    expect(after).toBe(3)
    expect(after).toBeLessThan(before)
  })

  it("gives the picker body horizontal padding so it is not flush against the frame", async () => {
    const host = fakeHost()
    const rpc = async () => ({ catalogStatus: "ok", providers })
    const controller = picker.registerModelPicker(host.ctx, {
      ui: host.ui, Dialog: host.dialog, rpc, repaint: () => {},
    })
    controller.open({ codebuddyId: "gpt", onPick: () => {} })
    await Promise.resolve()
    await Promise.resolve()

    const view = { Memo: (_k: string, _v: any, build: () => any) => build() }
    const tree = host.spec().render(view)
    const root = findNodes(tree, (n: any) => n.kind === "col" && n.props.key === "picker-root")[0]
    // The header is inset by the host; the body must be inset too, or the search
    // field / count / rows hug the frame and misalign with the title.
    expect(root.props.px).toBe(16)
  })

  it("renders each result row with capsule-like hover/press transitions and its own inset", async () => {
    const host = fakeHost()
    const rpc = async () => ({ catalogStatus: "ok", providers })
    const controller = picker.registerModelPicker(host.ctx, {
      ui: host.ui, Dialog: host.dialog, rpc, repaint: () => {},
    })
    controller.open({ codebuddyId: "gpt", onPick: () => {} })
    await Promise.resolve()
    await Promise.resolve()

    const view = { Memo: (_k: string, _v: any, build: () => any) => build() }
    const tree = host.spec().render(view)
    const list = findNodes(tree, (n: any) => n.kind === "virtualList")[0]
    const row = list.props.renderRow(0)
    // Smooth, capsule-like feel: rounded rows that react to hover and press.
    expect(row.props.radius).toBeGreaterThan(0)
    expect(row.props.px).toBeGreaterThanOrEqual(10)
    // The host validates hoverTransition as SECONDS in [0, 60] (not ms). A value
    // above 60 makes every rendered row throw and floods the dialog with errors.
    expect(row.props.hoverTransition).toBeGreaterThanOrEqual(0)
    expect(row.props.hoverTransition).toBeLessThanOrEqual(60)
    expect(row.props.pressScale).toBeDefined()
    expect(row.props.bounce).toBeDefined()
  })

  it("animates the result list on entry and lays out changes smoothly", async () => {
    const host = fakeHost()
    const rpc = async () => ({ catalogStatus: "ok", providers })
    const controller = picker.registerModelPicker(host.ctx, {
      ui: host.ui, Dialog: host.dialog, rpc, repaint: () => {},
    })
    controller.open({ codebuddyId: "gpt", onPick: () => {} })
    await Promise.resolve()
    await Promise.resolve()

    const view = { Memo: (_k: string, _v: any, build: () => any) => build() }
    const tree = host.spec().render(view)
    const list = findNodes(tree, (n: any) => n.kind === "virtualList")[0]
    // A presence enter transition makes results fade/slide in as the query changes.
    expect(list.props.enter).toBeTruthy()
    expect(list.props.layout).toBe(true)
  })

  it("shows a placeholder when the search has no matches", async () => {
    const host = fakeHost()
    const rpc = async () => ({ catalogStatus: "ok", providers })
    const controller = picker.registerModelPicker(host.ctx, {
      ui: host.ui, Dialog: host.dialog, rpc, repaint: () => {},
    })
    controller.open({ codebuddyId: "zzzznope", onPick: () => {} })
    await Promise.resolve()
    await Promise.resolve()
    host.editor.SetText("zzzznope")
    host.fireChanged()

    const view = { Memo: (_k: string, _v: any, build: () => any) => build() }
    const tree = host.spec().render(view)
    const emptyTexts = findNodes(tree, (n: any) => n.kind === "text" && /没有匹配/.test(n.props.content))
    expect(emptyTexts.length).toBeGreaterThan(0)
  })

  it("does not throw when opened before the catalog has loaded", async () => {
    const host = fakeHost()
    let resolveRpc: (v: any) => void = () => {}
    const rpc = () => new Promise<any>((resolve) => { resolveRpc = resolve })
    const controller = picker.registerModelPicker(host.ctx, {
      ui: host.ui, Dialog: host.dialog, rpc, repaint: () => {},
    })
    // Open before load() resolves — index is still null.
    controller.open({ codebuddyId: "gpt-5.4", onPick: () => {} })
    const view = { Memo: (_k: string, _v: any, build: () => any) => build() }
    expect(() => host.spec().render(view)).not.toThrow()
    const tree = host.spec().render(view)
    expect(tree).toBeTruthy()
    // The search box must use the real host node ui.field, not a nonexistent ui.textInput.
    expect(findNodes(tree, (n: any) => n.kind === "field").length).toBe(1)
    expect(findNodes(tree, (n: any) => n.kind === "textInput").length).toBe(0)
    // Resolve the catalog; the picker should now render real rows.
    resolveRpc({ catalogStatus: "ok", supportedCatalogVersion: "v10", catalogVersion: "v10", providers })
    await Promise.resolve()
    expect(() => host.spec().render(view)).not.toThrow()
  })
})
