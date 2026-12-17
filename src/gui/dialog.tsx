import type { JSX } from "solid-js"
import { createEffect, createSignal, onCleanup, onMount } from "solid-js"
import type { Ui } from "@opencode/plugin/gui"
import type { RateLimitInfo, Site, SiteInfo } from "../shared"
import { formatCredits, paceColor, paceLabel, type PaceLabel } from "./pace"
import type { Quota } from "./quota"
import { activeRateLimits, accountRow, checkinLabel, countdown, freshness, paceHint, pctInt, timeMarkerLeft } from "./dialog-helpers"

export interface QuotaDialogProps {
  quota: Quota
  /** Snapshot per site; the dialog shows the selected site's own last reading. */
  snapshots?: Partial<Record<Site, Quota>>
  /** The site a read is currently in flight for (null/undefined when idle). */
  pendingSite?: Site | null
  onRefresh: (site?: Site) => Promise<void>
  onLogin: (site: Site) => Promise<boolean>
  onClaimCheckin: (site: Site) => Promise<{ ok: boolean; credit: number; error: string | null }>
  onSwitchAccount: (site: Site, id: string) => Promise<{ ok: boolean; error: string | null }>
  onRemoveAccount: (site: Site, id: string) => Promise<{ ok: boolean; error: string | null }>
  /** In-app confirmation so deletion matches the settings page (native confirm is unreliable in a webview). */
  confirmRemove: (label: string) => Promise<boolean>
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

const siteUnavailable = (sites: SiteInfo[], s: Site): boolean => {
  const info = sites.find((x) => x.site === s)
  return info ? !info.available : false
}

/** True when there is no reading for the site and it is not a login problem. */
const isErrorState = (v: Quota, sites: SiteInfo[]): boolean =>
  v.status === "error" && !siteUnavailable(sites, v.site)

export function QuotaDialog(props: QuotaDialogProps): JSX.Element {
  const q = () => props.quota
  // The tag click paints the chosen site at once; props.quota catches up when
  // the RPC lands. Without this the dialog stayed on the old site until the
  // upstream call resolved, which made switching feel like a stall.
  const [selectedSite, setSelectedSite] = createSignal<Site | null>(null)
  const site = () => selectedSite() ?? q().site
  // The view follows the selected site's own snapshot. Never borrow the other
  // site's numbers while waiting, or while the target site failed/stale.
  const hasSnapshot = (): boolean => {
    const s = site()
    if (props.snapshots && props.snapshots[s]) return true
    return q().site === s
  }
  const view = (): Quota => {
    const s = site()
    if (props.snapshots && props.snapshots[s]) return props.snapshots[s] as Quota
    if (q().site === s) return q()
    // No reading for this site yet: fabricate an empty, still-loading shell.
    // Marking it "error" made the first switch show "读取失败" with no message
    // and made `loading()` unreachable, because loading requires status !== error.
    return { ...q(), site: s, remaining: null, used: null, total: null, usedPct: null, timePct: null, diff: null, cycleStart: null, cycleEnd: null, resetAt: null, fetchedAt: null, ageSeconds: null, error: null, rateLimits: [], checkin: null, status: "ok" as const }
  }
  const pending = () => props.pendingSite === site()
  const sites = (): SiteInfo[] => view().sites
  const loading = () => {
    const v = view()
    // A site with no snapshot yet shows the loading card while its read is
    // pending (or even before the pending flag reaches the dialog).
    return (pending() || !hasSnapshot()) && v.remaining === null && v.status !== "error"
  }
  const notLoggedIn = () => siteUnavailable(sites(), site())
  const errorState = () => isErrorState(view(), sites())
  const [busy, setBusy] = createSignal(false)
  const [logging, setLogging] = createSignal<Site | null>(null)
  const [claiming, setClaiming] = createSignal(false)
  const [switching, setSwitching] = createSignal<string | null>(null)
  const [removing, setRemoving] = createSignal<string | null>(null)
  const [actionError, setActionError] = createSignal<string | null>(null)
  // Ticks once a second so countdowns advance and expired cards disappear on time.
  const [nowMs, setNowMs] = createSignal(Date.now())
  const timer = setInterval(() => setNowMs(Date.now()), 1000)
  onCleanup(() => clearInterval(timer))
  const active = () => activeRateLimits(view().rateLimits, nowMs(), props.currentModel, props.currentSite)
  // A site switch supersedes the refresh that started before it. Older calls
  // must not clear the busy flag (or block the new tag) when they settle late.
  let refreshSeq = 0
  const refresh = async (s?: Site) => {
    const id = ++refreshSeq
    setBusy(true)
    try {
      await props.onRefresh(s)
    } finally {
      if (id === refreshSeq) setBusy(false)
    }
  }

  // Drop the optimistic choice once the store settles on the selected site.
  // A failed read for the target site keeps the selection: q() then carries the
  // target's errored payload, so clearing would bounce the dialog back to the
  // other site and hide the failure the user just hit.
  createEffect(() => {
    if (selectedSite() !== null && q().site === selectedSite()) setSelectedSite(null)
  })

  const login = async (s: Site) => {
    if (logging()) return
    setLogging(s)
    setActionError(null)
    try {
      const ok = await props.onLogin(s)
      if (!ok) setActionError("登录失败，请重试")
    } catch (error) {
      setActionError(String((error as Error)?.message ?? error))
    } finally {
      setLogging(null)
    }
  }

  const select = (s: Site) => {
    if (s !== site()) {
      setActionError(null)
      setSelectedSite(s)
      void refresh(s)
    }
  }

  const claim = async () => {
    if (claiming()) return
    setClaiming(true)
    setActionError(null)
    try {
      const result = await props.onClaimCheckin(site())
      if (!result.ok) setActionError(result.error ?? "签到失败，请重试")
    } catch (error) {
      setActionError(String((error as Error)?.message ?? error))
    } finally {
      setClaiming(false)
    }
  }

  const switchTo = async (id: string) => {
    if (switching()) return
    setSwitching(id)
    setActionError(null)
    try {
      const result = await props.onSwitchAccount(site(), id)
      if (!result.ok) setActionError(result.error ?? "切换账号失败，请重试")
    } catch (error) {
      setActionError(String((error as Error)?.message ?? error))
    } finally {
      setSwitching(null)
    }
  }

  // Only non-active accounts can be removed (the backend enforces this too), so
  // the entry is offered per account row rather than as a global action.
  const removeAccount = async (id: string, label: string) => {
    if (removing()) return
    if (!await props.confirmRemove(label)) return
    setRemoving(id)
    setActionError(null)
    try {
      const result = await props.onRemoveAccount(site(), id)
      if (!result.ok) setActionError(result.error ?? "删除账号失败，请重试")
    } catch (error) {
      setActionError(String((error as Error)?.message ?? error))
    } finally {
      setRemoving(null)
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
          background: "transparent", color: "inherit", "font-family": "inherit",
        }
      : {
          flex: "1", border: "1px solid",
          "border-color": "color-mix(in oklab, currentColor 22%, transparent)",
          background: "color-mix(in oklab, currentColor 5%, transparent)",
          color: "inherit", "font-size": "12px", padding: "8px 6px",
          "border-radius": "8px", cursor: "pointer", "font-weight": "600",
          "font-family": "inherit",
        }
    return (
      <button
        type="button"
        class="cq-tag"
        data-active={selected ? "true" : "false"}
        style={tagStyle}
        onClick={() => select(info.site)}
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
      </button>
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
        {isCurrent ? `当前模型限流中 · ${r.model}` : `该账号有限流 · ${r.model}（非当前模型）`}
      </div>
      <div class="cq-rl-countdown">{countdown(r.unlockAt, nowMs())}</div>
    </div>
  )

  const body = () => {
    const v = view()
    const rate = active()
    const load = loading()
    const freshInfo = freshness(v)
    return (
      <div style={{ "min-width": "340px" }}>
        <div style={{ display: "flex", gap: "4px", "margin-bottom": "10px" }}>
          {sites().map(tag)}
        </div>
        {(() => {
          const info = sites().find((s) => s.site === site())
          if (!info) return null
          const account = accountRow(info)
          return (
            <div style={{ display: "flex", gap: "4px", "margin-bottom": "10px", "flex-wrap": "wrap" }}>
              {account.accounts.map((a) => (
                <span style={{ display: "inline-flex", "align-items": "center", gap: "2px" }}>
                  <button
                    type="button"
                    class="cq-tag"
                    data-active={a.id === info.activeId ? "true" : "false"}
                    style={{
                      "font-size": "11px", padding: "4px 7px", "border-radius": "6px", cursor: "pointer",
                      border: "1px solid", "border-color": "color-mix(in oklab, currentColor 22%, transparent)",
                      background: "transparent", color: "inherit", "font-family": "inherit",
                    }}
                    onClick={() => void switchTo(a.id)}
                  >
                    {switching() === a.id ? "切换中…" : a.label}
                  </button>
                  {a.id !== info.activeId && (
                    <button
                      type="button"
                      class="cq-remove-acct"
                      title={`删除账号 ${a.label}`}
                      aria-label={`删除账号 ${a.label}`}
                      style={{
                        "font-size": "11px", padding: "4px 6px", "border-radius": "6px", cursor: "pointer",
                        border: "1px dashed color-mix(in oklab, currentColor 30%, transparent)",
                        background: "transparent", color: "#ff7a7a", "font-family": "inherit",
                      }}
                      onClick={() => void removeAccount(a.id, a.label)}
                    >
                      {removing() === a.id ? "删除中…" : "×"}
                    </button>
                  )}
                </span>
              ))}
              {account.canAdd && (
                <button
                  type="button"
                  style={{
                    "font-size": "11px", padding: "4px 7px", "border-radius": "6px", cursor: "pointer",
                    border: "1px dashed color-mix(in oklab, currentColor 30%, transparent)",
                    background: "transparent", color: "inherit", opacity: "0.85", "font-family": "inherit",
                  }}
                  onClick={() => void login(site())}
                >
                  {logging() === site() ? "登录中…" : "+ 添加账号"}
                </button>
              )}
            </div>
          )
        })()}
        {load && <div style={{ "font-size": "11px", opacity: "0.65", "margin-bottom": "8px" }}>刷新中…</div>}
        {actionError() && (
          <div role="alert" style={{ "font-size": "11px", color: "#ff7a7a", "margin-bottom": "8px" }}>
            {actionError()}
          </div>
        )}
        {(() => {
          const { current, others } = rate
          if (!current && others.length === 0) return null
          return (
            <div style={{ "margin-bottom": "12px" }}>
              {current && rateCard(current, true)}
              {others.map((r) => rateCard(r, false))}
            </div>
          )
        })()}
        <div style={{ display: "flex", "align-items": "center", gap: "6px", "font-size": "10px",
          color: freshInfo.color, "margin-bottom": "12px" }}>
          <span class="cq-dot" style={{ width: "6px", height: "6px", "border-radius": "50%", background: freshInfo.color }} />
          {load ? "刷新中…" : freshInfo.text}
        </div>

        {notLoggedIn() ? (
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
        ) : errorState() && !load ? (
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
            <div style={{ color: "var(--sub, #aab3c6)", "margin-bottom": "8px" }}>
              {v.error ? `读取失败：${v.error}` : "暂时无法读取额度，请稍后重试"}
            </div>
            <Button variant="contrast" busy={busy()} onClick={() => refresh(site())}>
              重试
            </Button>
          </div>
        ) : load ? (
          <div
            style={{
              padding: "16px 0", opacity: "0.55", "font-size": "12px", "text-align": "center",
            }}
          >
            正在读取{SITE_LABEL[site()]}额度…
          </div>
        ) : v.remaining === null ? (
          <div
            style={{
              padding: "12px",
              "border-radius": "10px",
              background: "color-mix(in oklab, currentColor 5%, transparent)",
              border: "1px dashed color-mix(in oklab, currentColor 24%, transparent)",
              "font-size": "12px",
              "line-height": "1.6",
              "text-align": "center",
              color: "var(--sub, #aab3c6)",
            }}
          >
            {SITE_LABEL[site()]}暂无额度数据
          </div>
        ) : (
          <>
            {v.status === "stale" && (
              <div role="alert" style={{ "font-size": "11px", color: "#ffb84d", "margin-bottom": "8px" }}>
                {v.error ? `刷新失败：${v.error}（显示上次数据）` : "刷新失败，显示上次数据"}
              </div>
            )}
            <div style={{ display: "flex", "align-items": "baseline", "justify-content": "space-between", "margin-bottom": "2px" }}>
              <span style={{ "font-size": "12px", opacity: "0.72" }}>本周期剩余额度</span>
              <span class="cq-amount" style={{ "font-size": "26px", "font-weight": "750", "font-variant-numeric": "tabular-nums" }}>
                {formatCredits(v.remaining)} <small style={{ "font-size": "12px", "font-weight": "500", opacity: "0.7" }}>积分</small>
              </span>
            </div>

            {/* Variant A: one bar for both progressions. Fill = credits used,
                white marker = elapsed time. Legend carries the numbers once. */}
            <div class="cq-track" style={{ position: "relative", height: "16px", "border-radius": "6px", background: "color-mix(in oklab, currentColor 12%, transparent)", "margin-top": "10px" }}>
              <div
                class="cq-fill"
                style={{
                  position: "absolute", left: "0", top: "0", bottom: "0",
                  width: `${Math.max(0, Math.min(100, v.usedPct ?? 0))}%`,
                  "border-radius": "6px",
                  color: paceColor(v),
                }}
              />
              {v.timePct !== null && (
                <div
                  class="cq-marker"
                  style={{
                    position: "absolute", top: "-3px", bottom: "-3px",
                    left: `${timeMarkerLeft(v.timePct)}%`,
                    width: "2px", background: "#fff", "border-radius": "2px", opacity: "0.9",
                  }}
                />
              )}
            </div>
            <div style={{ display: "flex", "justify-content": "space-between", "font-size": "10.5px", opacity: "0.8", "margin-top": "8px" }}>
              <span>● 已用进度 {pctInt(v.usedPct)}</span>
              <span>▏时间已过 {pctInt(v.timePct)}</span>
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
              <span style={{ "font-weight": "800", color: hintColor[hintTone[paceLabel(v)]] }}>
                {hintTone[paceLabel(v)] === "normal" ? "✓" : "!"}
              </span>
              <div>
                <div style={{ "font-weight": "700", color: hintColor[hintTone[paceLabel(v)]] }}>
                  {labelText[paceLabel(v)]}
                  {paceHint(v.diff)}
                </div>
                <div style={{ opacity: "0.72", "font-size": "10.5px" }}>
                  积分消耗{v.diff !== null && v.diff! < 0 ? "快于" : "慢于"}时间流逝，按当前速度
                  {v.diff !== null && v.diff! < 0 ? "可能在周期末前用完，建议控制用量。" : "可用到周期末。"}
                </div>
              </div>
            </div>

            {(() => {
              const label = checkinLabel(v.checkin)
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
              <div class="cq-row" style={row}><span style={key}>已使用</span><span style={val}>{formatCredits(v.used)} 积分</span></div>
              <div class="cq-row" style={row}><span style={key}>总额度</span><span style={val}>{formatCredits(v.total)} 积分</span></div>
              <div style={{ ...row, "border-bottom": "none" }}><span style={key}>到期 / 重置</span><span style={val}>{v.resetAt ?? "—"}</span></div>
            </div>
          </>
        )}
      </div>
    )
  }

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
