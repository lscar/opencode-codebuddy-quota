// Psychoscript GUI plugin for OpenCode Desktop (contract 1.22).
// Loaded directly by the host as CommonJS: no bundler, no ESM, no JSX.
// The host injects `require("@opencode/plugin")` and `require("@opencode/ui")`.
const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")
const { paceColor, remainingPercent, clampPct } = require("./battery.js")
const helpers = require("./dialog-helpers.js")
const { makeRpc } = require("./rpc.js")
const { createQuotaStore, DEFAULT_REFRESH_MINUTES } = require("./store.js")
const { registerDialog } = require("./dialog.js")
const { registerSettings } = require("./settings.js")
const { registerModelPicker } = require("./model-picker.js")

const NAVY = ui.hex("#0d1117")
const TRACK = ui.hex("#7f899c59") // rgba(127,137,156,.35)
const TRACK_EMPTY = ui.hex("#7f899c38") // rgba(127,137,156,.22)
const MUTED = ui.hex("#8b90a0")

/**
 * The old GUI derived quota from the store; on first paint no read has landed
 * yet, so render an empty track ("--") until a response arrives.
 */
const IDLE_QUOTA = { status: "error", site: "cn", remaining: null, total: null, diff: null, timePct: null, sites: [], checkin: null }

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Dialog = ctx.GetService("Dialog")
  const Store = ctx.GetService("Store")
  const Composer = ctx.GetService("Composer")

  const changed = ctx.CreateSignal()
  const repaint = () => changed.Fire()

  // refreshMinutes lives in memory so the settings page can retime the capsule
  // without the capsule polling the config file.
  const refreshMinutes = Store.Memory("refreshMinutes", DEFAULT_REFRESH_MINUTES)
  const rpc = makeRpc(Server)
  const store = createQuotaStore({
    rpc,
    refreshMinutes: {
      get: () => Number(refreshMinutes.Get()) || DEFAULT_REFRESH_MINUTES,
      set: (n) => refreshMinutes.Set(n),
    },
  })

  // Any store settle repaints every surface.
  store.subscribe(() => repaint())

  // Background safety-net timer: reschedules when the settings page changes the
  // interval. Hovering/opening the capsule or dialog refreshes sooner.
  let timer = null
  const armTimer = () => {
    if (timer !== null) clearInterval(timer)
    const mins = Number(refreshMinutes.Get()) || DEFAULT_REFRESH_MINUTES
    timer = setInterval(() => { void store.refresh() }, mins * 60 * 1000)
  }
  if (ctx.Disposing && typeof ctx.Disposing.Connect === "function") {
    ctx.Disposing.Connect(() => {
      if (timer !== null) clearInterval(timer)
      timer = null
    })
  }

  // Fire once when the plugin loads, without blocking setup: setup must stay
  // synchronous. A failed config read keeps the default interval.
  void task.spawn(async () => {
    try {
      const v = await rpc("config", {})
      if (v && typeof v.refreshMinutes === "number" && Number.isInteger(v.refreshMinutes)
        && v.refreshMinutes >= 1 && v.refreshMinutes <= 30) {
        refreshMinutes.Set(v.refreshMinutes)
      }
    } catch { /* keep the default */ }
    armTimer()
    // The first read must target a site that actually has an account. `read`
    // cannot tell us: a failed read swaps `sites` for the default empty shells,
    // so only `listAccounts` (which always returns the real list) can show
    // that only intl has a default account while cn would stay on "—".
    let boot = null
    try {
      const list = await rpc("listAccounts", {})
      boot = store.bootstrapSite(list && list.sites)
    } catch { /* fall back to cn */ }
    if (boot === "cn" || boot === "intl") await store.setViewSite(boot)
    else await store.refresh({ site: "cn" })
  })

  // The dialog and settings page share the store, the signal and the RPC.
  const dialogController = registerDialog(ctx, {
    ui,
    store,
    Dialog,
    Composer,
    helpers,
    changed,
    repaint,
    onStoreChange: (listener) => store.subscribe(listener),
  })

  const modelPicker = registerModelPicker(ctx, { ui, Dialog, rpc, repaint })

  registerSettings(ctx, {
    ui,
    rpc,
    Dialog,
    store,
    changed,
    repaint,
    modelPicker,
    onRefreshMinutes: () => { armTimer() },
  })

  const renderBattery = (view) => view.Memo("battery", changed.Version(), () => {
    const q = store.read() || IDLE_QUOTA
    const pct = remainingPercent(q)
    const pctNum = pct === null ? 0 : clampPct(pct)
    const label = q.site === "intl" ? "国际站" : "国内站"
    const title = pct === null
      ? `CodeBuddy 额度 · ${label}：暂不可用（点击查看/登录）`
      : `CodeBuddy 额度 · ${label}：剩余 ${pct.toFixed(2)}%`
    return ui.row(
      { key: "quota.battery", gap: 0, align: "center", justify: "end", w: "full", help: title },
      [
        ui.box(
          {
            key: "battery.shell",
            w: 52,
            h: 18,
            radius: 6,
            fill: pct === null ? TRACK_EMPTY : TRACK,
            clip: 6,
          },
          [
            ui.box(
              {
                key: "battery.fill",
                pin: { left: 0, top: 0 },
                h: "full",
                w: `${pctNum}%`,
                radius: 6,
                fill: ui.hex(paceColor(q.diff, q.timePct)),
              },
              [],
            ),
            ui.row(
              {
                key: "battery.label",
                w: "full",
                h: "full",
                align: "center",
                justify: "center",
              },
              [
                ui.text(pct === null ? "--" : String(pct), {
                  key: "battery.text",
                  size: 10,
                  weight: "bold",
                  tabular: true,
                  color: pct === null ? MUTED : NAVY,
                }),
              ],
            ),
          ],
        ),
      ],
    )
  })

  ctx.AddSlot({
    id: "quota-battery",
    at: "session.header",
    order: 50,
    render: (view) => view.Memo("quota-battery-slot", changed.Version(), () => ui.box(
      {
        key: "quota.battery.clickable",
        cursor: "pointer",
        hover: "surface-hover",
        radius: 6,
        onPress: () => {
          dialogController.onOpen()
          Dialog.Open("quota")
        },
        onHover: (event) => {
          if (event && event.entered) void store.refresh()
        },
      },
      [renderBattery(view)],
    )),
  })
})
