// The CodeBuddy settings page (AddSettingsPage id "codebuddy-quota"), built on
// the Psychoscript @opencode/ui node API.

const {
  makeConfigQueue, toChineseError, applyWriteResult, accountActionOptions, intervalOptions, parseInterval,
  accountsForSite, accountSummary, groupModels,
} = require("./settings-logic.js")
const { errorText } = require("./rpc.js")

function registerSettings(ctx, deps) {
  const { ui, rpc, Dialog, store, modelPicker } = deps
  const queueConfig = makeConfigQueue()

  // Page state; read inside buildPage, repainted via deps.repaint() on change.
  let minutes = 10
  let overwrite = false
  let autoActivities = true
  let sites = []
  let sitesLoaded = false
  let accountError = null
  let models = []
  let catalogStatus = "unreadable"
  let supportedCatalogVersion = "v10"
  let catalogVersion = null
  let expanded = null
  let openGroups = new Set()
  let done = {}
  let error = null
  let notice = null
  let contextK = 500
  let outputK = 64
  let pendingModel = null
  const writing = new Set()

  // Create the editors during setup, not lazily on first render: the host binds
  // a field to the n-th editor a setup creates (see gui/model-picker.js).
  const contextEditor = ctx.CreateEditor("500")
  const outputEditor = ctx.CreateEditor("64")
  const onLimitsChanged = () => deps.repaint()
  if (contextEditor.Changed && typeof contextEditor.Changed.Connect === "function") {
    contextEditor.Changed.Connect(onLimitsChanged)
  }
  if (outputEditor.Changed && typeof outputEditor.Changed.Connect === "function") {
    outputEditor.Changed.Connect(onLimitsChanged)
  }

  const loadConfig = async () => {
    try {
      const v = await rpc("config", {})
      if (v && typeof v.refreshMinutes === "number" && Number.isInteger(v.refreshMinutes)
        && v.refreshMinutes >= 1 && v.refreshMinutes <= 30) minutes = v.refreshMinutes
      if (v && typeof v.overwrite_config === "boolean") overwrite = v.overwrite_config
      if (v && typeof v.auto_activities === "boolean") autoActivities = v.auto_activities
      const validContext = v && typeof v.contextK === "number" && Number.isInteger(v.contextK)
        && v.contextK >= 1 && v.contextK <= 20000 ? v.contextK : null
      const validOutput = v && typeof v.outputK === "number" && Number.isInteger(v.outputK)
        && v.outputK >= 1 && v.outputK <= 20000 ? v.outputK : null
      if (validContext !== null && validOutput !== null && validOutput <= validContext) {
        contextK = validContext
        outputK = validOutput
        contextEditor.SetText(String(contextK))
        outputEditor.SetText(String(outputK))
      }
      deps.repaint()
    } catch { /* keep the defaults */ }
  }

  const loadAccounts = async () => {
    try {
      const r = await rpc("listAccounts", {})
      sites = (r && r.sites) || []
      sitesLoaded = true
      accountError = null
    } catch {
      sitesLoaded = true
      accountError = "账号列表加载失败，请稍后重试"
    }
    deps.repaint()
  }

  const loadProviders = async () => {
    const state = await modelPicker.load()
    catalogStatus = (state && state.catalogStatus) || "unreadable"
    supportedCatalogVersion = (state && state.supportedCatalogVersion) || "v10"
    catalogVersion = state ? state.catalogVersion : null
    deps.repaint()
  }

  const loadModels = async () => {
    try {
      const r = await rpc("listModels", {})
      models = (r && r.models) || []
    } catch { /* leave the list empty */ }
    deps.repaint()
  }

  // Initial reads are fire-and-forget: setup must stay synchronous.
  void task.spawn(async () => {
    await Promise.all([
      loadConfig(),
      loadAccounts().catch(() => {}),
      loadProviders().catch(() => { /* the picker simply offers nothing */ }),
      loadModels(),
    ])
  })

  // Only one banner may be visible: a stale success notice next to a new error
  // misleads the user about whether the failed write took effect.
  const setError = (value) => {
    notice = null
    error = value
    deps.repaint()
  }

  const guard = async (run, fallback) => {
    try {
      await run()
    } catch {
      setError(fallback)
    }
  }

  const writeInterval = async (value) => {
    notice = null
    const next = parseInterval(value)
    if (next === null) return
    const r = await queueConfig(() => rpc("setConfig", { refreshMinutes: next }))
    const shown = applyWriteResult({ refreshMinutes: minutes, overwrite }, r, { refreshMinutes: next })
    minutes = shown.refreshMinutes
    store.refreshMinutes.set(shown.refreshMinutes)
    overwrite = shown.overwrite
    error = r && r.ok ? null : toChineseError(r && r.error, "无法保存刷新间隔")
    deps.repaint()
    if (deps.onRefreshMinutes) deps.onRefreshMinutes(shown.refreshMinutes)
  }

  const writeOverwrite = async (value) => {
    notice = null
    // Send only the switch field so a concurrent interval write cannot be clobbered.
    const r = await queueConfig(() => rpc("setConfig", { overwrite_config: value }))
    const shown = applyWriteResult({ refreshMinutes: minutes, overwrite }, r, { refreshMinutes: minutes, overwrite_config: value })
    overwrite = shown.overwrite
    minutes = shown.refreshMinutes
    error = r && r.ok ? null : toChineseError(r && r.error, "无法保存覆盖配置开关")
    deps.repaint()
  }

  const writeAutoActivities = async (value) => {
    notice = null
    const r = await queueConfig(() => rpc("setConfig", { auto_activities: value }))
    if (r && typeof r.auto_activities === "boolean") autoActivities = r.auto_activities
    error = r && r.ok ? null : toChineseError(r && r.error, "无法保存自动参加活动开关")
    deps.repaint()
  }

  const parseLimitK = (text) => {
    if (typeof text !== "string" || !/^\d+$/.test(text)) return null
    const n = Number(text)
    return Number.isInteger(n) && n >= 1 && n <= 20000 ? n : null
  }

  const saveLimits = async () => {
    // A double-click must not queue two full config rewrites.
    if (writing.has("limits")) return
    writing.add("limits")
    notice = null
    try {
      const nextContext = parseLimitK(contextEditor.Text())
      const nextOutput = parseLimitK(outputEditor.Text())
      if (nextContext === null || nextOutput === null || nextOutput > nextContext) {
        error = "模型限额须为 1 到 20000 的正整数（k），且输出限额不超过上下文限额"
        return
      }
      const r = await queueConfig(() => rpc("setConfig", { contextK: nextContext, outputK: nextOutput }))
      if (r && r.ok) {
        contextK = typeof r.contextK === "number" ? r.contextK : nextContext
        outputK = typeof r.outputK === "number" ? r.outputK : nextOutput
        contextEditor.SetText(String(contextK))
        outputEditor.SetText(String(outputK))
        error = null
        notice = "已保存，模型配置将在后台更新"
      } else {
        error = toChineseError(r && r.error, "无法保存模型限额")
      }
    } catch (e) {
      error = toChineseError(errorText(e), "无法保存模型限额")
    } finally {
      writing.delete("limits")
      deps.repaint()
    }
  }

  const addAccount = async (site) => {
    notice = null
    try {
      const r = await rpc("login", { site })
      if (!r || !r.ok) {
        setError(toChineseError(r && r.error, "无法添加账号"))
        await loadAccounts().catch(() => {})
        return
      }
      setError(null)
      await loadAccounts().catch(() => {})
    } catch (e) {
      setError(toChineseError(errorText(e), "无法添加账号"))
    }
  }

  const manageAccounts = async (site) => {
    const list = accountsForSite(sites, site)
    if (list.length === 0) return
    const picked = await Dialog.SelectAsync({
      title: `管理账号 · ${site === "cn" ? "国内站" : "国际站"}`,
      options: list.map((a) => ({ label: a.label, value: a.id, description: a.id })),
    })
    if (!picked) return
    const account = list.find((a) => a.id === picked)
    if (!account) return
    const info = sites.find((s) => s.site === account.site)
    const isActive = !!info && info.activeId === account.id
    const actionOptions = accountActionOptions(isActive).map((o) => ({ label: o.title, value: o.value, description: o.description }))
    const action = await Dialog.SelectAsync({ title: `${account.label} · 操作`, options: actionOptions })
    if (!action || action === "remove-disabled") return
    if (action === "remove") {
      const ok = await Dialog.ConfirmAsync({
        title: "删除账号",
        body: `确定删除「${account.label}」？此操作不可撤销。`,
        destructive: true,
        confirmLabel: "删除",
        cancelLabel: "取消",
      })
      if (!ok) return
      try {
        const r = await rpc("removeAccount", { site: account.site, id: account.id })
        if (!r || !r.ok) setError(toChineseError(r && r.error, "无法删除账号"))
      } catch (e) {
        setError(toChineseError(errorText(e), "无法删除账号"))
      }
    } else if (action === "set-default") {
      try {
        const r = await rpc("switchAccount", { site: account.site, id: account.id })
        if (!r || !r.ok) {
          setError(toChineseError(r && r.error, "无法设为默认账号"))
        } else {
          // Clearing the snapshot first keeps a failed post-switch read from
          // showing the previous default's numbers under the new default.
          await store.clearSiteSnapshot(account.site).catch(() => {})
        }
      } catch (e) {
        setError(toChineseError(errorText(e), "无法设为默认账号"))
      }
    } else if (action === "clear") {
      try {
        const r = await rpc("renameAccount", { site: account.site, id: account.id, label: "" })
        if (!r || !r.ok) setError(toChineseError(r && r.error, "无法清除别名"))
      } catch (e) {
        setError(toChineseError(errorText(e), "无法清除别名"))
      }
    } else if (action === "rename") {
      const label = await Dialog.PromptAsync({
        title: "账号别名",
        body: "留空保存无效；要清除别名请用「清除别名」选项。",
        initial: account.label === account.id ? "" : account.label,
        confirmLabel: "保存",
        cancelLabel: "取消",
      })
      if (label === null || label === undefined) return
      try {
        const r = await rpc("renameAccount", { site: account.site, id: account.id, label })
        if (!r || !r.ok) setError(toChineseError(r && r.error, "无法保存别名"))
      } catch (e) {
        setError(toChineseError(errorText(e), "无法保存别名"))
      }
    }
    await loadAccounts().catch(() => {})
  }

  const writeExcluded = async (m, excluded) => {
    if (writing.has(m.id)) return
    writing.add(m.id)
    notice = null
    pendingModel = m.id
    deps.repaint()
    try {
      const r = await queueConfig(() => rpc("setModelExcluded", { codebuddyId: m.id, excluded }))
      if (r && r.ok) {
        models = models.map((x) => (x.id === m.id ? { ...x, excluded } : x))
        error = null
      } else {
        error = toChineseError(r && r.error, "无法保存过滤开关")
      }
    } finally {
      writing.delete(m.id)
      if (pendingModel === m.id) pendingModel = null
      deps.repaint()
    }
  }

  const pickMapping = (id) => {
    modelPicker.open({
      codebuddyId: id,
      onPick: async ({ provider, model }) => {
        if (typeof provider !== "string" || typeof model !== "string" || !provider || !model) return
        notice = null
        try {
          const r = await queueConfig(() => rpc("setModelMapping", { codebuddyId: id, provider, model }))
          if (r && r.ok) {
            done = { ...done, [id]: `${provider}/${model}` }
            // The server derives providerName from the persisted config; re-read
            // so the model moves into its vendor group instead of staying in 未映射.
            await loadModels()
            expanded = null
            error = null
          } else {
            error = toChineseError(r && r.error, "无法保存映射")
          }
        } catch (e) {
          // rpc() throws on transport failures; surface a message instead of an
          // unhandled rejection from the row's onPress callback.
          error = toChineseError(errorText(e), "无法保存映射")
        }
        deps.repaint()
      },
    })
  }

  // --- view ---

  const SITE_LABEL = { cn: "国内站", intl: "国际站" }

  const section = (key, title, rows) => ui.col({ key, w: "full", gap: 0, mt: 14 }, [
    ui.text(title, { key: "title", size: 12, weight: "semibold", color: "text-weak", mb: 6 }),
    ...rows,
  ])

  const refreshSection = () => section("refresh", "额度刷新", [
    ui.settingsRow(
      { key: "interval", id: "codebuddy-quota-refresh", title: "自动刷新间隔", description: "后台拉取额度的频率，1–30 分钟，改动立即生效" },
      ui.select({
        key: "interval-select",
        value: String(minutes),
        options: intervalOptions().map((o) => ({ value: o.value, label: o.label })),
        onChange: (e) => { void guard(() => writeInterval(e && e.value), "无法保存刷新间隔") },
      }),
    ),
    ui.settingsRow(
      {
        key: "auto-activities",
        id: "codebuddy-quota-auto-activities",
        title: "自动参加活动",
        description: "启动 5 分钟后自动签到并派出/领取猫猫旅行，已完成跳过",
      },
      ui.switch({
        key: "auto-activities-switch",
        label: "自动参加活动",
        checked: autoActivities,
        onChange: (e) => { void guard(() => writeAutoActivities(!!(e && e.checked)), "无法保存自动参加活动开关") },
      }),
    ),
  ])

  const accountsSection = () => {
    const rows = []
    if (!sitesLoaded) {
      rows.push(ui.settingsRow({ key: "loading", id: "codebuddy-quota-accounts-loading", title: "正在加载账号…", description: "正在读取各站点的登录状态与账号列表" }))
    }
    if (accountError) {
      rows.push(ui.settingsRow(
        { key: "acc-error", id: "codebuddy-quota-accounts-error", title: accountError },
        ui.button({ key: "retry", text: "重试", variant: "neutral", onPress: () => { accountError = null; deps.repaint(); void loadAccounts() } }),
      ))
    }
    for (const s of sites) {
      rows.push(ui.settingsRow(
        { key: `site:${s.site}`, id: `codebuddy-quota-site-${s.site}`, title: SITE_LABEL[s.site] || s.site, description: accountSummary(s) },
        ui.row({ key: "actions", gap: 8, align: "center" }, [
          ui.button({ key: "add", text: "添加账号", variant: "neutral", onPress: () => { void guard(() => addAccount(s.site), "无法添加账号") } }),
          ui.button({ key: "manage", text: "管理账号…", variant: "neutral", onPress: () => { void guard(() => manageAccounts(s.site), "账号管理失败") } }),
        ]),
      ))
    }
    return section("accounts", "账号", rows)
  }

  const modelRow = (m) => {
    const pending = pendingModel === m.id
    const title = `${m.id}${done[m.id] ? ` · 已配 ${done[m.id]}` : (m.mapped ? " · 已映射" : "")}`
    const controls = [
      ui.switch({
        key: "show",
        label: `显示 ${m.id}`,
        checked: !m.excluded,
        disabled: pending,
        onChange: (e) => { void guard(() => writeExcluded(m, !(e && e.checked)), "无法保存过滤开关") },
      }),
    ]
    if (pending) controls.push(ui.text("保存中…", { key: "saving", size: 11, color: "text-weaker" }))
    controls.push(ui.button({
      key: "mapping",
      text: expanded === m.id ? "收起" : "编辑映射",
      variant: "neutral",
      onPress: () => { expanded = expanded === m.id ? null : m.id; deps.repaint() },
    }))
    const rows = [ui.settingsRow(
      {
        key: `model:${m.id}`,
        id: `codebuddy-quota-model-${m.id}`,
        title,
        description: m.excluded ? "已过滤：该模型不会加入本地 provider" : undefined,
      },
      ui.row({ key: "controls", gap: 8, align: "center" }, controls),
    )]
    if (expanded === m.id) {
      rows.push(ui.settingsRow(
        {
          key: `mapping:${m.id}`,
          id: `codebuddy-quota-mapping-${m.id}`,
          title: `选择映射 · ${m.id}`,
          description: pending ? "正在保存过滤设置…" : "按厂商名或模型名前缀搜索；所有模型均可编辑",
        },
        ui.button({ key: "open", text: "打开搜索…", variant: "contrast", onPress: () => { void guard(() => pickMapping(m.id), "无法保存映射") } }),
      ))
    }
    return rows
  }

  const mappingSection = () => {
    const rows = []
    if (catalogStatus !== "ok") {
      rows.push(ui.col(
        { key: "catalog-warning", id: "codebuddy-quota-catalog-warning", gap: 3, px: 12, py: 10, radius: 9, mb: 8 },
        [
          ui.text("模型目录版本不兼容：插件不支持该版本", { key: "title", size: 12, weight: "semibold", color: "status-warning" }),
          ui.text(
            `插件不支持该版本：插件支持的数据版本 ${supportedCatalogVersion}，当前加载的数据版本 ${catalogVersion || "未知/缺失"}，请升级 OpenCode Desktop 后重试`,
            { key: "body", size: 11, color: "text-weak" },
          ),
        ],
      ))
    }
    rows.push(ui.settingsRow({ key: "about", id: "codebuddy-quota-models-about", title: "关于模型", description: "上游下发的可用模型都会列在这里；关掉某个模型，它就不会出现在模型选择器里。" }))
    if (models.length === 0) {
      rows.push(ui.settingsRow(
        { key: "empty", id: "codebuddy-quota-models-empty", title: "没有可用模型", description: "上游模型在打开额度弹窗时加载；若刚登录，先打开一次弹窗，再点此刷新列表" },
        ui.button({ key: "reload", text: "刷新列表", variant: "neutral", onPress: () => { void loadModels() } }),
      ))
    }
    for (const group of groupModels(models)) {
      const isOpen = openGroups.has(group.name)
      rows.push(ui.collapsible(
        {
          key: `group:${group.name}`,
          title: `${group.name}（${group.models.length}）`,
          open: isOpen,
          arrow: "after-title",
          onToggle: (e) => {
            if (e && e.open) openGroups.add(group.name)
            else openGroups.delete(group.name)
            deps.repaint()
          },
        },
        group.models.flatMap((m) => modelRow(m)),
      ))
    }
    return section("models", "模型", rows)
  }

  const limitsSection = () => section("limits", "模型限额（k）", [
    ui.settingsRow(
      { key: "context-limit", id: "codebuddy-quota-context-limit", title: "上下文限额（k）", description: "单位 k，1–20000，保存后立即生效" },
      ui.field({ key: "context-limit", editor: contextEditor, w: 180, placeholder: "500" }),
    ),
    ui.settingsRow(
      { key: "output-limit", id: "codebuddy-quota-output-limit", title: "输出限额（k）", description: "单位 k，不超过上下文限额，保存后立即生效" },
      ui.field({ key: "output-limit", editor: outputEditor, w: 180, placeholder: "64" }),
    ),
    ui.settingsRow(
      { key: "limits-save", id: "codebuddy-quota-limits-save", title: "保存后立即重写 opencode.jsonc 并更新模型配置" },
      ui.button({
        key: "save-limits",
        text: writing.has("limits") ? "保存中…" : "保存",
        variant: "contrast",
        disabled: writing.has("limits"),
        onPress: () => { void saveLimits() },
      }),
    ),
  ])

  const advancedSection = () => section("advanced", "高级", [
    ui.settingsRow(
      { key: "overwrite", id: "codebuddy-quota-overwrite", title: "升级时覆盖配置", description: "升级插件时用新版默认值重置配置文件，会丢掉你改过的映射和过滤；一般不需要开" },
      ui.switch({
        key: "overwrite-switch",
        label: "升级时覆盖配置",
        checked: overwrite,
        onChange: (e) => { void guard(() => writeOverwrite(!!(e && e.checked)), "无法保存覆盖配置开关") },
      }),
    ),
  ])

  const versionKey = () => [
    deps.changed ? deps.changed.Version() : "",
    minutes, overwrite ? 1 : 0, autoActivities ? 1 : 0, sitesLoaded ? 1 : 0, accountError || "", error || "", notice || "",
    contextEditor.Version(), outputEditor.Version(), contextK, outputK, writing.has("limits") ? 1 : 0,
    sites.map((s) => `${s.site}:${s.available ? 1 : 0}:${s.activeId || ""}:${(s.accounts || []).map((a) => `${a.id}=${a.label}`).join(",")}`).join(";"),
    models.map((m) => `${m.id}:${m.excluded ? 1 : 0}:${m.mapped ? 1 : 0}:${done[m.id] || ""}`).join(";"),
    catalogStatus, supportedCatalogVersion, catalogVersion || "",
    expanded || "", pendingModel || "",
  ].join("|")

  ctx.AddSettingsPage({
    id: "codebuddy-quota",
    title: "CodeBuddy",
    description: "额度刷新、签到、账号与模型映射",
    icon: "settings-gear",
    render: (viewObj) => viewObj.Memo("settings-page", versionKey(), () => ui.col(
      { key: "settings-root", w: "full", gap: 0 },
      [
        error
          ? ui.text(error, { key: "error", size: 12, color: "status-danger", py: 4, role: "alert" })
          : null,
        notice
          ? ui.text(notice, { key: "notice", size: 12, color: "status-success", py: 4 })
          : null,
        refreshSection(),
        accountsSection(),
        mappingSection(),
        limitsSection(),
        advancedSection(),
      ].filter(Boolean),
    )),
  })
}

module.exports = { registerSettings }
