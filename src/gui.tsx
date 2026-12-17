import { Plugin, Slot, Style } from "@opencode/plugin/gui"
import { createSignal, onCleanup } from "solid-js"
import type { Site } from "./shared"
import { CodebuddyQuota } from "../rpc"
import { Battery } from "./gui/battery"
import { QuotaDialog } from "./gui/dialog"
import { siteOfProvider } from "./gui/dialog-helpers"
import { formatPct, paceColor } from "./gui/pace"
import { remainingPercent, remainingShare, type Quota } from "./gui/quota"
import { createQuotaStore, HOVER_MIN_AGE_MS } from "./gui/store"
import { registerSettings } from "./gui/settings"
import dialogCss from "./gui/dialog.css?inline"

export default Plugin.define({
  setup(ctx) {
    // Scoped dialog styles. currentColor/color-mix follow the active OpenCode
    // theme, so the dialog stays in step with light/dark and custom themes.
    ctx.add(Style, dialogCss)

    // The client is read per request, not captured here: it changes when the
    // OpenCode server restarts, and a captured one would keep failing.
      const store = createQuotaStore(() => ctx.client.rpc(CodebuddyQuota))
    const [quota, setQuota] = createSignal<Quota>(store.read())
    onCleanup(store.subscribe(setQuota))
    onCleanup(store.start())

    // The interval is configurable on the server; start() already armed the
    // default 10-minute timer, so a successful config read just rebuilds it.
    // config() is fire-and-forget: setup() must stay synchronous (no thenable
    // return), and a failure here keeps the default rather than retrying.
    void ctx.client.rpc(CodebuddyQuota).config({})
      .then((r) => {
        const { refreshMinutes } = r as { refreshMinutes?: number }
        // Do not trust the RPC: match the server's 1..30 integer rule so a NaN
        // or 0 can never turn setInterval into a 0ms hot loop.
        if (typeof refreshMinutes === "number" && Number.isInteger(refreshMinutes)
            && refreshMinutes >= 1 && refreshMinutes <= 30) {
          store.setRefreshMs(refreshMinutes * 60_000)
        }
      })
      .catch(() => { /* startup race: keep the default 10 minutes */ })

    const openDetails = () => {
      // Refreshing here as well as on the dialog's mount would fire two requests
      // for one click, so the dialog owns that refresh.
      ctx.dialogs.open((dialog) => {
        // The subscription lives in its own component so its owner is the dialog's
        // render, not whatever scope `dialogs.open` happens to run in.
        const Live = () => {
          const [live, setLive] = createSignal<Quota>(store.read())
          const [snapshots, setSnapshots] = createSignal(store.snapshots())
          const [pendingSite, setPendingSite] = createSignal<Site | null>(store.pendingSite())
          const sync = (q: Quota) => {
            setLive(q)
            setSnapshots(store.snapshots())
            setPendingSite(store.pendingSite())
          }
          onCleanup(store.subscribe(sync))
          const model = () => ctx.screen.current()?.composer.model()
          return (
            <QuotaDialog
              quota={live()}
              snapshots={snapshots()}
              pendingSite={pendingSite()}
              ui={ctx.ui}
              currentModel={model()?.modelID}
              currentSite={siteOfProvider(model()?.providerID)}
              onRefresh={(site) => store.refresh({ force: true, site })}
              onLogin={(site) => store.login(site)}
              onClaimCheckin={(s) => store.claimCheckin(s)}
              onSwitchAccount={(s, id) => store.switchAccount(s, id)}
              onRemoveAccount={(s, id) => store.removeAccount(s, id)}
              confirmRemove={(label) => ctx.dialogs.confirm({
                title: "删除账号",
                description: `确定删除「${label}」？此操作不可撤销。`,
                confirm: "删除",
                danger: true,
              })}
              close={dialog.close}
            />
          )
        }
        return <Live />
      })
    }

    // Hover is the main way this refreshes: the background timer is only a safety
    // net, so pointing at the capsule pulls a reading that is older than a minute.
    // Use the site the capsule is actually showing (store.read().site), not the
    // last requested one, and respect the freshness window so a hover right after
    // a switch does not re-request the old site and steal the emit sequence.
    const onHover = () => {
      const site = store.read().site
      if (store.pendingSite() !== null) return
      void store.refresh({ maxAgeMs: HOVER_MIN_AGE_MS, site })
    }
    const SITE_LABEL = { cn: "国内站", intl: "国际站" } as const
    // Any site needing login shows an amber dot outside the capsule. Read the
    // quota signal, not store.read(): the latter is a plain variable that Solid
    // never tracks, so the dot froze on the first "needs login" verdict.
    const needsLogin = () => quota().sites.some((s) => !s.available)
    // Amber "!" when the active account has an open activity but today's claim
    // is not recorded. It is informational only: pointer-events none keeps the
    // whole capsule a single click target that opens the dialog.
    const checkinPending = () => quota().checkin?.pending === true

    // The capsule lives on the session header row — the only surface the
    // side-tabs layout leaves a plugin. See the design notes for why.
    //
    // Every value is read inside the JSX, not in the render body: a signal read
    // outside a tracked expression is evaluated once and then frozen, which is
    // why the capsule used to stay on "--" while the dialog showed live numbers.
    ctx.add(Slot, {
      at: "session.header",
      order: 50,
      render: () => (
        <button
          type="button"
          title={
            remainingShare(quota()) === null
              ? `CodeBuddy 额度 · ${SITE_LABEL[quota().site]}：暂不可用（点击查看/登录）`
              : `CodeBuddy 额度 · ${SITE_LABEL[quota().site]}：剩余 ${formatPct(remainingShare(quota()))}`
          }
          onMouseEnter={onHover}
          onFocus={onHover}
          onClick={openDetails}
          style={{
            position: "relative",
            background: "transparent",
            border: "none",
            padding: "2px 6px 2px 0",
            "margin-left": "auto",
            cursor: "pointer",
            "line-height": "0",
          }}
        >
          <Battery
            value={remainingPercent(quota())}
            color={paceColor(quota())}
            dim={quota().status === "stale"}
          />
          {needsLogin() && (
            <span
              style={{
                position: "absolute",
                top: "0",
                right: "0",
                width: "9px",
                height: "9px",
                "border-radius": "50%",
                background: "#ffb84d",
                border: "1.5px solid transparent",
              }}
            />
          )}
          {checkinPending() && !needsLogin() && (
            <span
              aria-hidden="true"
              style={{
                position: "absolute",
                top: "-4px",
                right: "-3px",
                width: "12px",
                height: "12px",
                "border-radius": "50%",
                background: "#ffb84d",
                color: "#1a1a1a",
                "font-size": "10px",
                "font-weight": "800",
                "line-height": "12px",
                "text-align": "center",
                "pointer-events": "none",
              }}
            >
              !
            </span>
          )}
        </button>
      ),
    })

    // The settings page shares this store so a new interval retimes the capsule.
    registerSettings(ctx, store)
  },
})
