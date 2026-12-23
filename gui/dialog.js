// The CodeBuddy quota dialog (Dialog id "quota"), built on the Psychoscript
// @opencode/ui node API (contract 1.22).
//
// A soft blue accent marks the selected site tag and active account, tinted cards
// group the pace/rate-limit notices, and the headline number stays theme-adaptive.
// Colors are hand-picked hex values that read on both light and dark themes.

const ACCENT = "#5b8cff"       // soft blue, legible in light and dark themes
const ACCENT_SOFT = "#5b8cff36" // ~14% tint for selected tag background
const ACCENT_GLOW = "#5b8cff80" // ~50% outline glow for selected tag
const GREEN = "#3ddc97"
const AMBER = "#ffb84d"
const RED = "#ff7a7a"
const MUTED = "#aab3c6"
const WHITE = "#ffffff"

/**
 * paceColor returns either "#rrggbb" or "rgb(r, g, b)" (its mid-ramp tint).
 * Normalize both to "#rrggbbaa" so gradient stops and alpha outlines are valid.
 */
function withAlpha(color, alphaHex) {
  let r, g, b
  if (color.startsWith("#")) {
    r = parseInt(color.slice(1, 3), 16)
    g = parseInt(color.slice(3, 5), 16)
    b = parseInt(color.slice(5, 7), 16)
  } else {
    const m = color.match(/(\d+),\s*(\d+),\s*(\d+)/)
    if (!m) return color
    r = +m[1]; g = +m[2]; b = +m[3]
  }
  return `#${[r, g, b].map((n) => n.toString(16).padStart(2, "0")).join("")}${alphaHex}`
}

function registerDialog(ctx, deps) {
  const { ui, store, Dialog, Composer, helpers: H } = deps

  // Dialog-local state; read inside buildRoot, which the host calls on every
  // repaint of the dialog body. The displayed site/account live in the store
  // (viewSite/viewId), so the dialog keeps no optimistic copy of them.
  let busy = false
  let loggingSite = null
  let claiming = false
  let claimingTravel = false
  let departingTravel = false
  let switchingId = null
  let removingId = null
  let actionError = null
  let refreshSeq = 0

  const site = () => store.viewSite()
  const hasSnapshot = () => {
    const s = site()
    return !!store.snapshots()[s] || store.read().site === s
  }
  const view = () => H.viewForSite(store.read(), store.snapshots(), site())

  /** The composer's selected model, pinned per site via its provider id. */
  const currentModel = () => {
    try {
      const m = Composer && Composer.Model ? Composer.Model() : null
      if (!m) return { model: undefined, site: undefined }
      return { model: m.modelId || m.modelID, site: H.siteOfProvider(m.providerId || m.providerID) }
    } catch {
      return { model: undefined, site: undefined }
    }
  }

  const snapKey = (sites) => (Array.isArray(sites) ? sites : [])
    .map((s) => `${s.site}:${s.available ? 1 : 0}:${s.activeId || ""}:${(s.accounts || []).map((a) => `${a.id}=${a.label}`).join(",")}`)
    .join(";")
  const versionFor = (nowMs) => {
    const q = view()
    const model = currentModel()
    const rl = H.activeRateLimits(q.rateLimits, nowMs, model.model, model.site)
    const rlSig = (rl.current ? `c:${H.countdown(rl.current.unlockAt, nowMs)}` : "")
      + rl.others.map((r) => `o:${r.site}:${r.model}:${H.countdown(r.unlockAt, nowMs)}`).join(",")
    return [
      deps.changed.Version(), q.status, q.site, q.remaining, q.used, q.total, q.usedPct, q.timePct, q.diff,
      q.resetAt, q.error, q.ageSeconds, H.checkinKey(q.checkin), H.travelKey(q.travel), rlSig, store.pendingSite() || "",
      actionError || "", loggingSite || "", claiming ? 1 : 0, claimingTravel ? 1 : 0, departingTravel ? 1 : 0,
      switchingId || "", removingId || "", busy ? 1 : 0,
      site(), store.displayAccount(site()) || "", H.siteUnavailable(q.sites, site()) ? 1 : 0, snapKey(q.sites),
    ].join("|")
  }

  const refresh = async (s) => {
    const target = s || site()
    const id = ++refreshSeq
    busy = true
    try {
      await store.refresh({ site: target })
    } finally {
      if (id === refreshSeq) busy = false
    }
  }

  const select = (s) => {
    if (s === site()) return
    actionError = null
    void store.setViewSite(s)
  }

  const login = async (s) => {
    if (loggingSite) return
    loggingSite = s
    actionError = null
    deps.repaint()
    try {
      const r = await store.login(s)
      if (!r.ok) actionError = "登录失败，请重试"
    } catch (e) {
      actionError = String((e && e.message) || e)
    } finally {
      loggingSite = null
      deps.repaint()
    }
  }

  const claim = async () => {
    if (claiming) return
    claiming = true
    actionError = null
    deps.repaint()
    try {
      const r = await store.claimCheckin(site(), store.displayAccount(site()))
      if (!r.ok) actionError = r.error || "签到失败，请重试"
    } catch (e) {
      actionError = String((e && e.message) || e)
    } finally {
      claiming = false
      deps.repaint()
    }
  }

  const claimTravel = async () => {
    if (claimingTravel) return
    claimingTravel = true
    actionError = null
    deps.repaint()
    try {
      const r = await store.claimTravel(site(), store.displayAccount(site()))
      if (!r.ok) actionError = r.error || "领取失败，请重试"
    } catch (e) {
      actionError = String((e && e.message) || e)
    } finally {
      claimingTravel = false
      deps.repaint()
    }
  }

  const departTravel = async () => {
    if (departingTravel) return
    departingTravel = true
    actionError = null
    deps.repaint()
    try {
      const r = await store.departTravel(site(), store.displayAccount(site()))
      if (!r.ok) actionError = r.error || "派出失败，请重试"
    } catch (e) {
      actionError = String((e && e.message) || e)
    } finally {
      departingTravel = false
      deps.repaint()
    }
  }

  const switchTo = async (id) => {
    if (switchingId) return
    switchingId = id
    actionError = null
    deps.repaint()
    try {
      // Viewing an account is a display change only: never switch the
      // credential/default account from the dialog. setViewAccount only
      // resolves on success and throws otherwise, so a catch covers failure.
      await store.setViewAccount(site(), id)
    } catch (e) {
      actionError = "查看账号失败，请重试"
    } finally {
      switchingId = null
      deps.repaint()
    }
  }

  const removeAccount = async (id, label) => {
    if (removingId) return
    const confirmed = await Dialog.ConfirmAsync({
      title: "删除账号",
      body: `确定删除「${label}」？此操作不可撤销。`,
      destructive: true,
      confirmLabel: "删除",
      cancelLabel: "取消",
    })
    if (!confirmed) return
    removingId = id
    actionError = null
    deps.repaint()
    try {
      const r = await store.removeAccount(site(), id)
      if (!r.ok) actionError = r.error || "删除账号失败，请重试"
    } catch (e) {
      actionError = String((e && e.message) || e)
    } finally {
      removingId = null
      deps.repaint()
    }
  }

  /** The composer's selected model, pinned per site via its provider id. */
  const buildTag = (info) => {
    const selected = info.site === site()
    const children = [
      ui.box({
        key: "dot",
        w: 6,
        h: 6,
        radius: 3,
        fill: ui.hex(info.available ? GREEN : RED),
        // The freshness/status dot keeps a gentle halo (old .cq-dot).
        outline: ui.hex(info.available ? `${GREEN}24` : `${RED}24`),
        outlineWidth: 3,
      }),
      ui.text(H.siteLabel(info.site), {
        key: "label",
        size: 12,
        weight: "semibold",
        color: selected ? ui.hex(ACCENT) : "text-strong",
      }),
    ]
    if (!info.available) {
      children.push(ui.text(loggingSite === info.site ? "登录中…" : "· 登录", { key: "state", size: 10, color: "text-weaker" }))
    }
    return ui.row(
      {
        key: `tag:${info.site}`,
        grow: 1,
        gap: 6,
        align: "center",
        justify: "center",
        px: 6,
        py: 8,
        radius: 8,
        // Selected tag: soft-blue accent fill + tinted border + outer glow,
        // matching the old [data-active="true"] .cq-tag look.
        border: selected ? ui.hex(ACCENT) : "border-base",
        fill: selected ? ui.hex(ACCENT_SOFT) : "surface-1",
        outline: selected ? ui.hex(ACCENT_GLOW) : undefined,
        outlineWidth: 1,
        shadow: selected ? "raised" : undefined,
        hover: "surface-hover",
        pressScale: 0.97,
        bounce: true,
        onPress: () => select(info.site),
        help: selected ? `${H.siteLabel(info.site)}（当前）` : `查看${H.siteLabel(info.site)}`,
      },
      children,
    )
  }

  const buildAccountRow = (info) => {
    const row = H.accountRow(info)
    const chips = []
    const displayed = store.displayAccount(info.site)
    for (const a of row.accounts) {
      // Highlight the account whose data is on screen; keep the delete badge
      // guarded by the default account (the backend refuses to remove it).
      const active = a.id === displayed
      const busyAcct = switchingId === a.id || removingId === a.id
      // Each account is a roomy pill; non-default ones get a small ❌ pinned to
      // the top-right corner. The default account has no delete affordance (the
      // backend refuses to remove it), matching the settings page.
      const accountPill = ui.row({
        key: `acct:${a.id}`,
        gap: 2,
        align: "center",
        justify: "center",
        px: 10,
        py: 7,
        radius: 7,
        border: active ? ui.hex(ACCENT) : "border-base",
        fill: active ? ui.hex(ACCENT_SOFT) : ui.hex("#00000000"),
        outline: active ? ui.hex(ACCENT_GLOW) : undefined,
        outlineWidth: 1,
        shadow: active ? "raised" : undefined,
        hover: "surface-hover",
        pressScale: 0.97,
        disabled: busyAcct,
        onPress: () => { void switchTo(a.id) },
        help: active ? `${a.label}（当前查看）` : `查看该账号 ${a.label}`,
      }, [
        ui.text(switchingId === a.id ? "查看中…" : a.label, {
          key: "label",
          size: 12,
          weight: "semibold",
          color: active ? ui.hex(ACCENT) : "text-base",
        }),
      ])
      const children = [accountPill]
      if (a.id !== info.activeId) {
        // A circular ❌ badge overlaps the pill's top-right corner. Presses on
        // the badge belong to its own handler; the pill's view-account handler
        // never fires for them.
        children.push(ui.row({
          key: `acct-del:${a.id}`,
          label: `删除账号 ${a.label}`,
          help: `删除账号 ${a.label}`,
          pin: { right: -4, top: -5 },
          w: 15,
          h: 15,
          center: true,
          radius: 8,
          fill: ui.hex("#ffffff"),
          border: ui.hex(`${RED}99`),
          hover: ui.hex(`${RED}30`),
          disabled: busyAcct,
          onPress: () => { void removeAccount(a.id, a.label) },
        }, [
          ui.text("×", { key: "x", size: 11, weight: "bold", color: ui.hex(RED) }),
        ]))
      }
      chips.push(ui.box({ key: `acct-slot:${a.id}` }, children))
    }
    if (row.canAdd) {
      chips.push(ui.row({
        key: "acct-add",
        gap: 2,
        align: "center",
        px: 7,
        py: 4,
        radius: 6,
        border: "border-base",
        fill: ui.hex("#00000000"),
        opacity: 0.85,
        hover: "surface-hover",
        disabled: loggingSite !== null,
        onPress: () => { void login(site()) },
      }, [
        ui.text(loggingSite === site() ? "登录中…" : "+ 添加账号", {
          key: "label",
          size: 11,
          color: "text-base",
        }),
      ]))
    }
    return ui.row({ key: "accounts", w: "full", gap: 4, wrap: true, align: "center", mt: 10, mb: 10 }, chips)
  }

  const rateCard = (r, isCurrent, nowMs) => {
    // Old .cq-rl-alert (red) / .cq-rl-normal (amber): tinted fill + glowing
    // border, with the headline tinted to match. Kept readable on both themes.
    const accent = isCurrent ? RED : AMBER
    return ui.col(
      {
        key: `rl:${r.site}:${r.accountId}:${r.model}`,
        w: "full",
        gap: 3,
        px: 12,
        py: 10,
        radius: 9,
        border: ui.hex(isCurrent ? `${RED}99` : `${AMBER}66`),
        fill: ui.hex(isCurrent ? `${RED}24` : `${AMBER}1a`),
        outline: ui.hex(isCurrent ? `${RED}38` : `${AMBER}1f`),
        outlineWidth: 1,
        mb: 8,
        help: r.message,
      },
      [
        ui.text(H.limitTitle(r, isCurrent), { key: "head", size: 12, weight: "bold", color: ui.hex(accent) }),
        ui.text(H.countdown(r.unlockAt, nowMs), { key: "count", size: 12, weight: "semibold", color: ui.hex(accent), tabular: true }),
      ],
    )
  }

  const hintColor = (tone) => (tone === "normal" ? ui.hex("#3ddc97") : tone === "over" ? ui.hex("#ff7a7a") : ui.hex("#ffb84d"))

  const detailRow = (key, label, value, mt) => ui.row(
    { key, w: "full", justify: "between", align: "center", py: 6, mt },
    [
      ui.text(label, { key: "k", size: 12, color: "text-weak" }),
      ui.text(value, { key: "v", size: 12, color: "text-base", tabular: true, selectable: true }),
    ],
  )

  const noticeCard = (title, body, buttonText, onPress) => ui.col(
    {
      key: "notice",
      w: "full",
      gap: 8,
      pad: 12,
      radius: 10,
      border: "border-base",
      fill: "surface-1",
      outline: ui.hex(`${MUTED}1f`),
      outlineWidth: 1,
      align: "center",
      mt: 8,
    },
    [
      ui.text(title, { key: "title", size: 12, color: "text-weak", textAlign: "center", lineHeight: 19 }),
      buttonText ? ui.button({ key: "action", text: buttonText, variant: "contrast", onPress }) : null,
      body ? ui.text(body, { key: "body", size: 10, color: "text-weaker", textAlign: "center" }) : null,
    ].filter(Boolean),
  )

  const buildBody = (nowMs) => {
    const v = view()
    const s = site()
    const info = v.sites.find((x) => x.site === s)
    const notLoggedIn = H.siteUnavailable(v.sites, s)
    const errorState = H.isErrorState(v, v.sites)
    const load = H.isLoading(v, { hasSnapshot: hasSnapshot(), pending: store.pendingSite() === s })
    const fresh = H.freshness(v)
    const model = currentModel()
    const { current, others } = H.activeRateLimits(v.rateLimits, nowMs, model.model, model.site)
    const out = []

    out.push(ui.row({ key: "site-tags", w: "full", gap: 4, mb: 6 }, v.sites.map(buildTag)))
    if (info) out.push(buildAccountRow(info))
    if (load) out.push(ui.text("刷新中…", { key: "loading", size: 11, color: "text-weaker", mt: 4 }))
    if (actionError) {
      out.push(ui.text(actionError, { key: "action-error", size: 11, color: "status-danger", mt: 4, role: "alert" }))
    }

    if (current || others.length > 0) {
      const cards = []
      if (current) cards.push(rateCard(current, true, nowMs))
      for (const r of others) cards.push(rateCard(r, false, nowMs))
      out.push(ui.col({ key: "limits", w: "full", mt: 6 }, cards))
    }

    out.push(ui.row({ key: "fresh", w: "full", gap: 6, align: "center", mt: 8 }, [
      ui.box({
        key: "dot",
        w: 6,
        h: 6,
        radius: 3,
        fill: ui.hex(fresh.color),
        outline: ui.hex(`${fresh.color}24`),
        outlineWidth: 3,
      }),
      ui.text(load ? "刷新中…" : fresh.text, { key: "text", size: 10, color: ui.hex(fresh.color) }),
    ]))

    if (notLoggedIn) {
      out.push(noticeCard(
        `${H.siteLabel(s)}未登录或认证已过期`,
        "打开浏览器授权，插件自行轮询获取凭据；无需安装 CodeBuddy CLI。",
        loggingSite === s ? "登录中…" : `登录${H.siteLabel(s)}`,
        () => { void login(s) },
      ))
    } else if (errorState && !load) {
      out.push(noticeCard(v.error ? `读取失败：${v.error}` : "暂时无法读取额度，请稍后重试", null, "重试", () => { void refresh(s) }))
    } else if (load) {
      out.push(ui.text(`正在读取${H.siteLabel(s)}额度…`, {
        key: "loading-text", size: 12, color: "text-weaker", textAlign: "center", py: 16, w: "full",
      }))
    } else if (v.remaining === null) {
      out.push(noticeCard(`${H.siteLabel(s)}暂无额度数据`, null, "刷新", () => { void refresh(s) }))
    } else {
      if (v.status === "stale") {
        out.push(ui.text(
          v.error ? `刷新失败：${v.error}（显示上次数据）` : "刷新失败，显示上次数据",
          { key: "stale", size: 11, color: "status-warning", mt: 8, role: "alert" },
        ))
      }
      out.push(ui.row({ key: "amount", w: "full", justify: "between", align: "end", mt: 8 }, [
        ui.text("本周期剩余额度", { key: "k", size: 12, color: "text-weak" }),
        ui.row({ key: "v", gap: 4, align: "end" }, [
          // Keep the headline theme-adaptive: a fixed white number was invisible
          // on light themes. text-strong stays legible in both schemes.
          ui.text(H.fmtCredits(v.remaining), { key: "num", size: 26, weight: "bold", tabular: true, color: "text-strong" }),
          ui.text("积分", { key: "unit", size: 12, color: "text-weak" }),
        ]),
      ]))

      // One bar for both progressions: fill = credits used, marker = elapsed time.
      // A gentle same-hue gradient gives depth without the harsh white highlight
      // that made the earlier bar glare on light themes. No glow/shadow here.
      const usedPct = H.clampPct(v.usedPct === null ? 0 : v.usedPct)
      const paceFill = H.paceColor(v.diff, v.timePct)
      const trackChildren = [ui.box(
        {
          key: "fill",
          pin: { left: 0, top: 0, bottom: 0 },
          w: `${usedPct}%`,
          radius: 6,
          fill: ui.hex(paceFill),
          angle: 100,
        },
        [],
      )]
      if (v.timePct !== null) {
        // `pin.left` requires a finite number of points; a percentage string is
        // rejected by the host ("expected a finite number, got string"). Place
        // the marker with a zero-height spacer sized to the elapsed percentage
        // instead, then hang the 2pt line off its trailing edge.
        const markerLeft = H.timeMarkerLeft(v.timePct)
        trackChildren.push(ui.row(
          {
            key: "marker-slot",
            pin: { left: 0, top: 0, bottom: 0 },
            w: `${markerLeft}%`,
            justify: "end",
          },
          [
            ui.box(
              {
                key: "marker",
                w: 2,
                h: "full",
                radius: 1,
                fill: ui.hex(WHITE),
                opacity: 0.9,
                outline: ui.hex("#ffffffbf"),
                outlineWidth: 2,
              },
              [],
            ),
          ],
        ))
      }
      out.push(ui.box({ key: "track", w: "full", h: 16, radius: 6, fill: "surface-3", clip: 6, mt: 10 }, trackChildren))
      out.push(ui.row({ key: "legend", w: "full", justify: "between", mt: 8 }, [
        ui.text(`● 已用进度 ${H.pctInt(v.usedPct)}`, { key: "used", size: 10, color: "text-weak" }),
        ui.text(`▏时间已过 ${H.pctInt(v.timePct)}`, { key: "time", size: 10, color: "text-weak" }),
      ]))

      const pace = H.paceCopy(v)
      // The old .cq-hint was a faint tinted panel with a hairline highlight.
      // Use a very light gradient wash + outline to reproduce that depth.
      const toneColor = pace.tone === "normal" ? GREEN : pace.tone === "over" ? RED : AMBER
      out.push(ui.row(
        {
          key: "hint",
          w: "full",
          gap: 9,
          align: "start",
          px: 12,
          py: 10,
          radius: 9,
          border: "border-weak",
          gradient: [ui.hex(`${toneColor}14`), ui.hex(`${toneColor}05`)],
          angle: 180,
          outline: ui.hex(`${toneColor}1f`),
          outlineWidth: 1,
          mt: 12,
        },
        [
          ui.text(pace.tone === "normal" ? "✓" : "!", { key: "icon", size: 13, weight: "bold", color: hintColor(pace.tone) }),
          ui.col({ key: "copy", gap: 2, grow: 1 }, [
            ui.text(pace.headline, { key: "head", size: 12, weight: "bold", color: hintColor(pace.tone) }),
            ui.text(pace.body, { key: "body", size: 10, color: "text-weak" }),
          ]),
        ],
      ))

      const label = H.checkinLabel(v.checkin)
      if (label) {
        out.push(ui.row({ key: "checkin", w: "full", justify: "between", align: "center", mt: 10, py: 2 }, [
          ui.text(label.text, { key: "text", size: 12, color: "text-weak" }),
          label.canClaim
            ? ui.button({
              key: "claim", text: "领取", variant: "neutral", size: "small", loading: claiming,
              disabled: claiming, onPress: () => { void claim() },
            })
            : null,
        ].filter(Boolean)))
      }

      const tl = H.travelLabel(v.travel)
      if (tl) {
        out.push(ui.row({ key: "travel", w: "full", justify: "between", align: "center", mt: 10, py: 2 }, [
          ui.text(tl.text, { key: "text", size: 12, color: "text-weak" }),
          tl.canClaim
            ? ui.button({
              key: "travel-claim", text: "领取", variant: "neutral", size: "small", loading: claimingTravel,
              disabled: claimingTravel, onPress: () => { void claimTravel() },
            })
            : null,
          tl.canDepart
            ? ui.button({
              key: "travel-depart", text: "派出", variant: "neutral", size: "small", loading: departingTravel,
              disabled: departingTravel, onPress: () => { void departTravel() },
            })
            : null,
        ].filter(Boolean)))
      }

      // Separators sit only *between* rows. No top/bottom rule, so the block
      // reads as a list rather than a half-closed table.
      out.push(detailRow("used", "已使用", `${H.fmtCredits(v.used)} 积分`, 12))
      out.push(ui.divider({ key: "sep-used" }))
      out.push(detailRow("total", "总额度", `${H.fmtCredits(v.total)} 积分`))
      out.push(ui.divider({ key: "sep-total" }))
      out.push(detailRow("reset", "到期 / 重置", v.resetAt || "—"))
    }

    return ui.col({ key: "quota-body", w: "full", gap: 0 }, out)
  }

  // A countdown needs a per-second repaint only while a rate limit with a known
  // unlock time is showing. These loops end on their own once no limit is left.
  let ticking = false
  let tickHandle = null
  let disposed = false
  const needsTick = () => {
    if (disposed) return false
    const v = view()
    return (v.rateLimits || []).some((r) => r && typeof r.unlockAt === "number")
  }
  const tickLoop = async () => {
    if (ticking) return
    ticking = true
    try {
      while (needsTick()) {
        if (typeof task.wait === "function") await task.wait(1)
        else await new Promise((resolve) => { tickHandle = setTimeout(resolve, 1000) })
        if (!needsTick()) break
        deps.repaint()
      }
    } finally {
      ticking = false
      tickHandle = null
    }
  }
  deps.onStoreChange(() => {
    if (needsTick() && !ticking) void task.spawn(tickLoop)
  })
  if (ctx.Disposing && typeof ctx.Disposing.Connect === "function") {
    ctx.Disposing.Connect(() => {
      disposed = true
      if (tickHandle !== null) clearTimeout(tickHandle)
    })
  }

  ctx.AddDialog({
    id: "quota",
    title: "CodeBuddy 额度",
    size: "normal",
    onDismiss: () => {
      actionError = null
    },
    render: (viewObj) => {
      const nowMs = deps.now ? deps.now() : Date.now()
      return viewObj.Memo("quota-dialog", versionFor(nowMs), () => ui.col(
        { key: "quota-dialog-root", w: "full", pad: 16, gap: 0 },
        [
          ui.dialogHeader({ key: "header", title: `CodeBuddy 额度 · ${H.siteLabel(site())}`, closeLabel: "关闭" }),
          buildBody(nowMs),
          ui.row({ key: "footer", w: "full", justify: "end", mt: 12 }, [
            ui.button({
              key: "refresh", text: "刷新", variant: "neutral", loading: busy,
              onPress: () => { void refresh(site()) },
            }),
          ]),
        ],
      ))
    },
  })

  return {
    /** Opened by the header capsule: start a fresh read. */
    onOpen() {
      busy = false
      refreshSeq = 0
      actionError = null
      deps.repaint()
      void task.spawn(async () => { await refresh(site()) })
    },
    refresh,
    select,
  }
}

module.exports = { registerDialog }
