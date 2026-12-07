import type { JSX } from "solid-js"
import { createSignal, onCleanup, onMount } from "solid-js"
import type { Ui } from "@opencode/plugin/gui"
import type { RateLimitInfo, Site, SiteInfo } from "../shared"
import { formatCredits, paceColor, paceLabel, type PaceLabel } from "./pace"
import type { Quota } from "./quota"
import { activeRateLimits, accountRow, checkinLabel, countdown, freshness, paceHint, pctInt, timeMarkerLeft } from "./dialog-helpers"

export interface QuotaDialogProps {
  quota: Quota
  onRefresh: (site?: Site) => Promise<void>
  onLogin: (site: Site) => Promise<boolean>
  onClaimCheckin: (site: Site) => Promise<void>
  onSwitchAccount: (site: Site, id: string) => Promise<void>
  close: () => void
  /** The model selected in the composer, used to pin the current model's limit card. */
  currentModel?: string
  /** Site of the current model (from its CodeBuddy provider), for site-aware matching. */
  currentSite?: Site
  /** Only the two host components the dialog draws with. */
  ui: Pick<Ui, "Dialog" | "Button">
}

const labelText: Record<PaceLabel, string> = {
  normal: "节奏正常",
  ahead: "略慢于时间",
  fast: "略快于时间",
  over: "超支",
  unknown: "—",
}

const hintTone: Record<PaceLabel, "normal" | "fast" | "over"> = {
  normal: "normal",
  ahead: "normal",
  fast: "fast",
  over: "over",
  unknown: "fast",
}

const hintColor: Record<"normal" | "fast" | "over", string> = {
  normal: "#3ddc97",
  fast: "#ffb84d",
  over: "#ff7a7a",
}

const row: JSX.CSSProperties = {
  display: "flex",
  "justify-content": "space-between",
  gap: "12px",
  padding: "6px 0",
  "font-size": "12px",
  "border-bottom": "1px dashed rgba(128,128,128,.25)",
}
const key: JSX.CSSProperties = { opacity: "0.62" }
const val: JSX.CSSProperties = { "font-variant-numeric": "tabular-nums" }

const SITE_LABEL: Record<Site, string> = { cn: "国内站", intl: "国际站" }

export function QuotaDialog(props: QuotaDialogProps): JSX.Element {
  const q = () => props.quota
  const site = () => q().site
  const sites = (): SiteInfo[] => q().sites
  const unusable = () => q().status === "error" || q().remaining === null
  const fresh = () => freshness(q())
  const [busy, setBusy] = createSignal(false)
  const [logging, setLogging] = createSignal<Site | null>(null)
  const [claiming, setClaiming] = createSignal(false)
  const [switching, setSwitching] = createSignal<string | null>(null)
  // Ticks once a second so countdowns advance and expired cards disappear on time.
  const [nowMs, setNowMs] = createSignal(Date.now())
  const timer = setInterval(() => setNowMs(Date.now()), 1000)
  onCleanup(() => clearInterval(timer))
  const active = () => activeRateLimits(q().rateLimits, nowMs(), props.currentModel, props.currentSite)

  const refresh = async (s?: Site) => {
    if (busy()) return
    setBusy(true)
    try {
      await props.onRefresh(s)
    } finally {
      setBusy(false)
    }
  }

  const login = async (s: Site) => {
    if (logging()) return
    setLogging(s)
    try {
      await props.onLogin(s)
    } finally {
      setLogging(null)
    }
  }

  const select = (s: Site) => {
    if (s !== site()) void refresh(s)
  }

  const claim = async () => {
    if (claiming()) return
    setClaiming(true)
    try {
      await props.onClaimCheckin(site())
    } finally {
      setClaiming(false)
    }
  }

  const switchTo = async (id: string) => {
    if (switching()) return
    setSwitching(id)
    try {
      await props.onSwitchAccount(site(), id)
    } finally {
      setSwitching(null)
    }
  }

  const Dialog = props.ui.Dialog
  const Button = props.ui.Button

  const tag = (info: SiteInfo): JSX.Element => {
    const selected = info.site === site()
    // The selected look (soft-accent border/glow/text) lives in dialog.css via
    // [data-active]; leave these props off so the class is not overridden by
    // an inline value (inline style always wins over a stylesheet).
    const tagStyle: JSX.CSSProperties = selected
      ? {
          flex: "1", border: "1px solid", "font-size": "12px", padding: "8px 6px",
          "border-radius": "8px", cursor: "pointer", "font-weight": "600",
        }
      : {
          flex: "1", border: "1px solid",
          "border-color": "color-mix(in oklab, currentColor 22%, transparent)",
          background: "color-mix(in oklab, currentColor 5%, transparent)",
          color: "inherit", "font-size": "12px", padding: "8px 6px",
          "border-radius": "8px", cursor: "pointer", "font-weight": "600",
        }
    return (
      <div
        class="cq-tag"
        data-active={selected ? "true" : "false"}
        style={tagStyle}
        onClick={() => (info.available ? select(info.site) : login(info.site))}
      >
        <span
          class="cq-dot"
          style={{
            "display": "inline-block",
            width: "6px",
            height: "6px",
            "border-radius": "50%",
            "margin-right": "6px",
            "vertical-align": "middle",
            background: info.available ? "#3ddc97" : "#ff7a7a",
          }}
        />
        {SITE_LABEL[info.site]}
        {!info.available && (
          <span style={{ "margin-left": "6px", "font-size": "10px", opacity: "0.8" }}>
            {logging() === info.site ? "登录中…" : "· 登录"}
          </span>
        )}
      </div>
    )
  }

  const rateCard = (r: RateLimitInfo, isCurrent: boolean): JSX.Element => (
    <div
      class={isCurrent ? "cq-rl-card cq-rl-alert" : "cq-rl-card cq-rl-normal"}
      // The upstream message is verbose; showing it inline makes every extra
      // limit push the quota numbers down. Hover keeps it one line tall.
      title={r.message}
      style={{ "margin-bottom": "8px" }}
    >
      <div class="cq-rl-head">
        {isCurrent ? `当前模型限流中 · ${r.model}` : `该站点有限流 · ${r.model}（非当前模型）`}
      </div>
      <div class="cq-rl-countdown">{countdown(r.unlockAt, nowMs())}</div>
    </div>
  )

  const body = () => (
    <div style={{ "min-width": "340px" }}>
      <div style={{ display: "flex", gap: "4px", "margin-bottom": "10px" }}>
        {sites().map(tag)}
      </div>
      {(() => {
        const info = sites().find((s) => s.site === site())
        if (!info) return null
        const row = accountRow(info)
        return (
          <div style={{ display: "flex", gap: "4px", "margin-bottom": "10px", "flex-wrap": "wrap" }}>
            {row.accounts.map((a) => (
              <div
                class="cq-tag"
                data-active={a.id === info.activeId ? "true" : "false"}
                style={{
                  "font-size": "11px", padding: "4px 7px", "border-radius": "6px", cursor: "pointer",
                  border: "1px solid", "border-color": "color-mix(in oklab, currentColor 22%, transparent)",
                }}
                onClick={() => void switchTo(a.id)}
              >
                {switching() === a.id ? "切换中…" : a.label}
              </div>
            ))}
            {row.canAdd && (
              <div
                style={{
                  "font-size": "11px", padding: "4px 7px", "border-radius": "6px", cursor: "pointer",
                  border: "1px dashed color-mix(in oklab, currentColor 30%, transparent)",
                  opacity: "0.85",
                }}
                onClick={() => void login(site())}
              >
                {logging() === site() ? "登录中…" : "+ 添加账号"}
              </div>
            )}
          </div>
        )
      })()}
      {(() => {
        const { current, others } = active()
        if (!current && others.length === 0) return null
        return (
          <div style={{ "margin-bottom": "12px" }}>
            {current && rateCard(current, true)}
            {others.map((r) => rateCard(r, false))}
          </div>
        )
      })()}
      <div style={{ display: "flex", "align-items": "center", gap: "6px", "font-size": "10px",
        color: fresh().color, "margin-bottom": "12px" }}>
        <span class="cq-dot" style={{ width: "6px", height: "6px", "border-radius": "50%", background: fresh().color }} />
        {fresh().text}
      </div>

      {unusable() ? (
        <div
          style={{
            padding: "12px",
            "border-radius": "10px",
            background: "color-mix(in oklab, currentColor 5%, transparent)",
            border: "1px dashed color-mix(in oklab, currentColor 24%, transparent)",
            "font-size": "12px",
            "line-height": "1.6",
            "text-align": "center",
          }}
        >
          <div style={{ color: "var(--sub, #aab3c6)", "margin-bottom": "10px" }}>
            <b style={{ color: "#ffb84d" }}>{SITE_LABEL[site()]}未登录</b>或认证已过期
          </div>
          <Button
            variant="contrast"
            busy={logging() === site()}
            onClick={() => login(site())}
          >
            登录{SITE_LABEL[site()]}
          </Button>
          <div style={{ "font-size": "10px", opacity: "0.6", "margin-top": "10px" }}>
            打开浏览器授权，插件自行轮询获取凭据；无需安装 CodeBuddy CLI。
          </div>
        </div>
      ) : (
        <>
          <div style={{ display: "flex", "align-items": "baseline", "justify-content": "space-between", "margin-bottom": "2px" }}>
            <span style={{ "font-size": "12px", opacity: "0.72" }}>本周期剩余额度</span>
            <span class="cq-amount" style={{ "font-size": "26px", "font-weight": "750", "font-variant-numeric": "tabular-nums" }}>
              {formatCredits(q().remaining)} <small style={{ "font-size": "12px", "font-weight": "500", opacity: "0.7" }}>积分</small>
            </span>
          </div>

          {/* Variant A: one bar for both progressions. Fill = credits used,
              white marker = elapsed time. Legend carries the numbers once. */}
          <div class="cq-track" style={{ position: "relative", height: "16px", "border-radius": "6px", background: "color-mix(in oklab, currentColor 12%, transparent)", "margin-top": "10px" }}>
            <div
              class="cq-fill"
              style={{
                position: "absolute", left: "0", top: "0", bottom: "0",
                width: `${Math.max(0, Math.min(100, q().usedPct ?? 0))}%`,
                "border-radius": "6px",
                // The flowing gradient lives in dialog.css (.cq-fill). Setting
                // color here makes currentColor resolve to the pace colour there.
                color: paceColor(q()),
              }}
            />
            {q().timePct !== null && (
              <div
                class="cq-marker"
                style={{
                  position: "absolute", top: "-3px", bottom: "-3px",
                  left: `${timeMarkerLeft(q().timePct)}%`,
                  width: "2px", background: "#fff", "border-radius": "2px", opacity: "0.9",
                }}
              />
            )}
          </div>
          <div style={{ display: "flex", "justify-content": "space-between", "font-size": "10.5px", opacity: "0.8", "margin-top": "8px" }}>
            <span>● 已用进度 {pctInt(q().usedPct)}</span>
            <span>▏时间已过 {pctInt(q().timePct)}</span>
          </div>

          <div
            class="cq-hint"
            style={{
              display: "flex", gap: "9px", "align-items": "flex-start",
              "border-radius": "9px", padding: "10px 12px", "font-size": "12px",
              border: "1px solid color-mix(in oklab, currentColor 12%, transparent)",
              "margin-top": "12px",
            }}
          >
            <span style={{ "font-weight": "800", color: hintColor[hintTone[paceLabel(q())]] }}>
              {hintTone[paceLabel(q())] === "normal" ? "✓" : "!"}
            </span>
            <div>
              <div style={{ "font-weight": "700", color: hintColor[hintTone[paceLabel(q())]] }}>
                {labelText[paceLabel(q())]}
                {paceHint(q().diff)}
              </div>
              <div style={{ opacity: "0.72", "font-size": "10.5px" }}>
                积分消耗{q().diff !== null && q().diff! < 0 ? "快于" : "慢于"}时间流逝，按当前速度
                {q().diff !== null && q().diff! < 0 ? "可能在周期末前用完，建议控制用量。" : "可用到周期末。"}
              </div>
            </div>
          </div>

          {(() => {
            const label = checkinLabel(q().checkin)
            if (!label) return null
            return (
              <div style={{ ...row, "margin-top": "10px" }}>
                <span style={key}>{label.text}</span>
                {label.canClaim && (
                  <Button variant="neutral" busy={claiming()} onClick={() => void claim()}>
                    领取
                  </Button>
                )}
              </div>
            )
          })()}

          <div style={{ "margin-top": "13px", "border-top": "1px solid rgba(255,255,255,.1)", "padding-top": "6px" }}>
            <div class="cq-row" style={row}><span style={key}>已使用</span><span style={val}>{formatCredits(q().used)} 积分</span></div>
            <div class="cq-row" style={row}><span style={key}>总额度</span><span style={val}>{formatCredits(q().total)} 积分</span></div>
            <div style={{ ...row, "border-bottom": "none" }}><span style={key}>到期 / 重置</span><span style={val}>{q().resetAt ?? "—"}</span></div>
          </div>
        </>
      )}
    </div>
  )

  onMount(() => {
    void refresh(site())
  })

  return (
    <Dialog
      title={`CodeBuddy 额度 · ${SITE_LABEL[site()]}`}
      size="fit"
      footer={
        <Button variant="neutral" busy={busy()} onClick={() => refresh(site())}>
          刷新
        </Button>
      }
    >
      {body()}
    </Dialog>
  )
}
