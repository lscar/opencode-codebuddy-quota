import type { JSX } from "solid-js"
import { createSignal } from "solid-js"
import { For } from "solid-js"
import { SettingsPage } from "@opencode/plugin/gui"
import type { SetupContext } from "@opencode/plugin/gui"
import { CodebuddyQuota } from "../../rpc"
import type { SiteInfo } from "../shared"
import { accountsForSite, accountSummary, allowedProviders, applyWriteResult, intervalOptions, makeConfigQueue, parseInterval, toChineseError, toSearchOptions, type SearchOption } from "./settings-logic"

type Ctx = SetupContext<unknown>
type Store = { setRefreshMs(ms: number): void }
type ModelItem = { id: string; name: string; mapped: boolean; excluded: boolean }

/**
 * The CodeBuddy settings page: refresh cadence, the overwrite_config opt-in,
 * and per-model filter/mapping controls for every usable upstream model.
 * Registered from `gui.tsx`'s setup, so it shares the capsule's store.
 */
export function registerSettings(ctx: Ctx, store: Store): void {
  const rpc = () => ctx.client.rpc(CodebuddyQuota)

  const [minutes, setMinutes] = createSignal(10)
  const [overwrite, setOverwrite] = createSignal(false)
  const [autoCheckin, setAutoCheckin] = createSignal(true)
  const [sites, setSites] = createSignal<SiteInfo[]>([])
  const [models, setModels] = createSignal<ModelItem[]>([])
  const [options, setOptions] = createSignal<SearchOption[]>([])
  const [expanded, setExpanded] = createSignal<string | null>(null)
  const [done, setDone] = createSignal<Record<string, string>>({})
  const [error, setError] = createSignal<string | null>(null)
  // One in-flight write per model: a second toggle before the first resolves
  // would otherwise arrive out of order and desync the switch from the config.
  const writing = new Set<string>()
  const [pendingModel, setPendingModel] = createSignal<string | null>(null)
  // All config writes share one queue so a stale write cannot land after a
  // newer one and clobber a different field (refresh / overwrite / models).
  const queueConfig = makeConfigQueue()

  // Wrap a fire-and-forget write so a rejected RPC still reports a Chinese
  // error instead of becoming an unhandled rejection with no feedback.
  const guard = async (run: () => Promise<void>, fallback: string) => {
    try {
      await run()
    } catch {
      setError(fallback)
    }
  }

  // Fire-and-forget: setup must stay synchronous, so the initial reads resolve
  // into signals later rather than blocking the page's registration.
  void rpc().config({}).then((r) => {
    const v = r as { refreshMinutes?: number; overwrite_config?: boolean; auto_checkin?: boolean }
    if (typeof v.refreshMinutes === "number" && Number.isInteger(v.refreshMinutes)
        && v.refreshMinutes >= 1 && v.refreshMinutes <= 30) setMinutes(v.refreshMinutes)
    if (typeof v.overwrite_config === "boolean") setOverwrite(v.overwrite_config)
    if (typeof v.auto_checkin === "boolean") setAutoCheckin(v.auto_checkin)
  }).catch(() => { /* keep the defaults */ })

  const [sitesLoaded, setSitesLoaded] = createSignal(false)
  const [accountError, setAccountError] = createSignal<string | null>(null)
  const loadAccounts = async () => {
    try {
      const r = await rpc().listAccounts({}) as { sites?: SiteInfo[] }
      setSites(r.sites ?? [])
      setSitesLoaded(true)
      setAccountError(null)
    } catch {
      setSitesLoaded(true)
      setAccountError("账号列表加载失败，请稍后重试")
    }
  }
  void loadAccounts().catch(() => { /* no accounts to show */ })

  const loadProviders = async () => {
    const r = await rpc().listModelsDev({}) as {
      usedProviders?: string[]
      providers?: []
    }
    setOptions(toSearchOptions(r.providers ?? [], allowedProviders(r.usedProviders ?? [])))
  }
  void loadProviders().catch(() => { /* the picker simply offers nothing */ })

  // The server already reduced the upstream catalog to the CLI-allowlisted,
  // usable models for both sites; listModels merges them by id and reports each
  // model's mapped/excluded state straight from the user's config.
  const loadModels = () => {
    void rpc().listModels({}).then((r) => {
      setModels((r as { models?: ModelItem[] }).models ?? [])
    }).catch(() => { /* leave the list empty */ })
  }
  loadModels()

  const writeInterval = async (value: string) => {
    const next = parseInterval(value)
    if (next === null) return
    // Only send the field being changed; the server preserves the other.
    const r = await queueConfig(() => rpc().setConfig({ refreshMinutes: next })) as {
      ok?: boolean; refreshMinutes?: number; overwrite_config?: boolean; error?: string | null
    }
    // On success use the written value; on failure restore the disk snapshot so
    // the select never shows a value the file does not hold.
    const shown = applyWriteResult(
      { refreshMinutes: minutes(), overwrite: overwrite() },
      r,
      { refreshMinutes: next },
    )
    setMinutes(shown.refreshMinutes)
    store.setRefreshMs(shown.refreshMinutes * 60_000)
    setOverwrite(shown.overwrite)
    setError(r.ok ? null : toChineseError(r.error, "无法保存刷新间隔"))
  }
  const changeInterval = (value: string) => void guard(() => writeInterval(value), "无法保存刷新间隔")

  const writeOverwrite = async (value: boolean) => {
    // Send only the switch field: no stale interval value is carried along, so
    // a concurrent interval write cannot be clobbered by this one.
    const r = await queueConfig(() => rpc().setConfig({ overwrite_config: value })) as {
      ok?: boolean; refreshMinutes?: number; overwrite_config?: boolean; error?: string | null
    }
    const shown = applyWriteResult(
      { refreshMinutes: minutes(), overwrite: overwrite() },
      r,
      { refreshMinutes: minutes(), overwrite_config: value },
    )
    setOverwrite(shown.overwrite)
    setMinutes(shown.refreshMinutes)
    setError(r.ok ? null : toChineseError(r.error, "无法保存覆盖配置开关"))
  }
  const changeOverwrite = (value: boolean) => void guard(() => writeOverwrite(value), "无法保存覆盖配置开关")

  const writeAutoCheckin = async (value: boolean) => {
    const r = await queueConfig(() => rpc().setConfig({ auto_checkin: value })) as {
      ok?: boolean; auto_checkin?: boolean; error?: string | null
    }
    setAutoCheckin(typeof r.auto_checkin === "boolean" ? r.auto_checkin : autoCheckin())
    setError(r.ok ? null : toChineseError(r.error, "无法保存签到开关"))
  }
  const changeAutoCheckin = (value: boolean) => void guard(() => writeAutoCheckin(value), "无法保存签到开关")

  /**
   * Add an account by running the browser login again. The server archives a
   * different uid alongside the existing one and activates it, so the site
   * ends up with two accounts. Re-logging the same account just replaces it.
   */
  const addAccount = async (site: "cn" | "intl") => {
    const r = await rpc().login({ site }) as { ok?: boolean; error?: string | null }
    if (!r.ok) {
      setError(toChineseError(r.error, "无法添加账号"))
      return
    }
    setError(null)
    await loadAccounts().catch(() => {})
  }

  /**
   * Account management lives here, not in the dialog. A `select` picks the
   * account, a second `select` picks the action. `prompt` refuses empty input,
   * so clearing an alias is its own option that sends `label: ""`.
   */
  const manageAccounts = async (site: "cn" | "intl") => {
    const list = accountsForSite(sites(), site)
    if (list.length === 0) return
    const picked = await ctx.dialogs.select({
      title: `管理账号 · ${site === "cn" ? "国内站" : "国际站"}`,
      options: list.map((a) => ({
        title: a.label,
        description: a.id,
        value: a,
      })),
    })
    if (!picked) return
    const isActive = sites().find((s) => s.site === picked.site)?.activeId === picked.id
    const options = [
      { title: "重命名", value: "rename" },
      { title: "清除别名", value: "clear" },
      ...(isActive ? [] : [{ title: "删除账号", value: "remove" }]),
    ]
    const action = await ctx.dialogs.select({ title: `${picked.label} · 操作`, options })
    if (!action) return
    if (action === "remove") {
      const ok = await ctx.dialogs.confirm({
        title: "删除账号", description: `确定删除「${picked.label}」？此操作不可撤销。`,
        confirm: "删除", danger: true,
      })
      if (!ok) return
      const r = await rpc().removeAccount({ site: picked.site, id: picked.id }) as {
        ok?: boolean; error?: string | null
      }
      if (!r.ok) setError(toChineseError(r.error, "无法删除账号"))
    } else if (action === "clear") {
      const r = await rpc().renameAccount({ site: picked.site, id: picked.id, label: "" }) as {
        ok?: boolean; error?: string | null
      }
      if (!r.ok) setError(toChineseError(r.error, "无法清除别名"))
    } else {
      const label = await ctx.dialogs.prompt({
        title: "账号别名", description: "留空保存无效；要清除别名请用「清除别名」选项。",
        value: picked.label === picked.id ? "" : picked.label,
      })
      if (label === undefined) return
      const r = await rpc().renameAccount({ site: picked.site, id: picked.id, label }) as {
        ok?: boolean; error?: string | null
      }
      if (!r.ok) setError(toChineseError(r.error, "无法保存别名"))
    }
    await loadAccounts().catch(() => {})
  }

  const writeExcluded = async (m: ModelItem, excluded: boolean) => {
    if (writing.has(m.id)) return
    writing.add(m.id)
    setPendingModel(m.id)
    try {
      const r = await queueConfig(() => rpc().setModelExcluded({ codebuddyId: m.id, excluded })) as {
        ok?: boolean; error?: string | null
      }
      if (r.ok) {
        // Functional update: a stale response cannot overwrite a newer toggle.
        setModels((prev) => prev.map((x) => (x.id === m.id ? { ...x, excluded } : x)))
        setError(null)
      } else {
        setError(toChineseError(r.error, "无法保存过滤开关"))
      }
    } finally {
      writing.delete(m.id)
      setPendingModel((cur) => (cur === m.id ? null : cur))
    }
  }
  const changeExcluded = (m: ModelItem, excluded: boolean) =>
    void guard(() => writeExcluded(m, excluded), "无法保存过滤开关")

  const pickMappingInner = async (id: string) => {
    // The catalog may have arrived after this page first loaded; a click is a
    // good moment to re-read so the picker is never empty for a real model.
    if (options().length === 0) {
      // A catalogue load failure is not a mapping write failure; report it as
      // such so the user knows to retry rather than assuming the save failed.
      try {
        await loadProviders()
      } catch {
        setError("目录加载失败，请重试")
        return
      }
    }
    const value = await ctx.dialogs.select({
      title: `选择映射 · ${id}`,
      placeholder: "输入厂商或模型前缀…",
      options: options(),
    })
    if (!value) return
    const { provider, model } = JSON.parse(value) as { provider: string; model: string }
    const r = await queueConfig(() => rpc().setModelMapping({ codebuddyId: id, provider, model })) as {
      ok?: boolean; error?: string | null
    }
    if (r.ok) {
      setDone({ ...done(), [id]: `${provider}/${model}` })
      setModels((prev) => prev.map((x) => (x.id === id ? { ...x, mapped: true } : x)))
      setExpanded(null)
      setError(null)
    } else {
      setError(toChineseError(r.error, "无法保存映射"))
    }
  }
  const pickMapping = (id: string) => void guard(() => pickMappingInner(id), "无法保存映射")

  const Select = ctx.ui.Select
  const Row = ctx.ui.SettingsRow
  const Section = ctx.ui.SettingsSection
  const Switch = ctx.ui.Switch

  const refreshSection = (): JSX.Element => (
    <Section title="额度刷新">
      <Row title="自动刷新间隔" description="后台拉取额度的频率，1–30 分钟，改动立即生效">
        <Select
          label="自动刷新间隔"
          options={intervalOptions()}
          value={String(minutes())}
          onChange={changeInterval}
        />
      </Row>
      <Row
        title="启动时自动签到"
        description="启动 5 分钟后检查今日签到，已签则跳过；失败不重试。感叹号只是提醒，点弹窗里的「领取」可立即签"
      >
        <Switch
          label="启动时自动签到"
          hideLabel
          checked={autoCheckin()}
          onChange={(v) => void changeAutoCheckin(v)}
        />
      </Row>
    </Section>
  )

  const accountsSection = (): JSX.Element => (
    <Section title="账号">
      {!sitesLoaded() && (
        <Row title="正在加载账号…" description="正在读取各站点的登录状态与账号列表" />
      )}
      {accountError() && (
        <Row title={accountError()!}>
          <ctx.ui.Button variant="neutral" onClick={() => { setAccountError(null); void loadAccounts() }}>
            重试
          </ctx.ui.Button>
        </Row>
      )}
      <For each={sites()}>
        {(s) => (
          <Row
            title={s.site === "cn" ? "国内站" : "国际站"}
            description={accountSummary(s)}
          >
            <div style={{ display: "flex", "align-items": "center", gap: "8px" }}>
              <ctx.ui.Button
                variant="neutral"
                onClick={() => void guard(() => addAccount(s.site), "无法添加账号")}
              >
                添加账号
              </ctx.ui.Button>
              <ctx.ui.Button variant="neutral" onClick={() => void guard(() => manageAccounts(s.site), "账号管理失败")}>
                管理账号…
              </ctx.ui.Button>
            </div>
          </Row>
        )}
      </For>
    </Section>
  )

  const mappingSection = (): JSX.Element => (
    <Section title="模型">
      <Row title="关于模型" description="上游下发的可用模型都会列在这里；关掉某个模型，它就不会出现在模型选择器里。" />
      {models().length === 0 ? (
        <Row
          title="没有可用模型"
          description="上游模型在打开额度弹窗时加载；若刚登录，先打开一次弹窗，再点此刷新列表"
        >
          <ctx.ui.Button variant="neutral" onClick={loadModels}>
            刷新列表
          </ctx.ui.Button>
        </Row>
      ) : (
        <For each={models()}>
          {(m) => {
            const pending = () => pendingModel() === m.id
            return (
              <>
                <Row
                  title={`${m.id}${done()[m.id] ? ` · 已配 ${done()[m.id]}` : (m.mapped ? " · 已映射" : "")}`}
                  description={m.excluded ? "已过滤：该模型不会加入本地 provider" : undefined}
                >
                  <div style={{ display: "flex", "align-items": "center", gap: "8px" }}>
                    <Switch
                      label={`过滤 ${m.id}`}
                      checked={m.excluded}
                      onChange={(v) => void changeExcluded(m, v)}
                    />
                    {pending() && <span style={{ "font-size": "11px", opacity: "0.7" }}>保存中…</span>}
                    <ctx.ui.Button
                      variant="neutral"
                      onClick={() => (expanded() === m.id ? setExpanded(null) : setExpanded(m.id))}
                    >
                      {expanded() === m.id ? "收起" : "编辑映射"}
                    </ctx.ui.Button>
                  </div>
                </Row>
                {expanded() === m.id && (
                  <Row
                    title={`选择映射 · ${m.id}`}
                    description={pending() ? "正在保存过滤设置…" : "按厂商名或模型名前缀搜索；所有模型均可编辑"}
                  >
                    <ctx.ui.Button variant="contrast" onClick={() => void pickMapping(m.id)}>
                      打开搜索…
                    </ctx.ui.Button>
                  </Row>
                )}
              </>
            )
          }}
        </For>
      )}
    </Section>
  )

  const advancedSection = (): JSX.Element => (
    <Section title="高级">
      <Row
        title="升级时覆盖配置"
        description="升级插件时用新版默认值重置配置文件，会丢掉你改过的映射和过滤；一般不需要开"
      >
        <Switch
          label="升级时覆盖配置"
          hideLabel
          checked={overwrite()}
          onChange={(v) => void changeOverwrite(v)}
        />
      </Row>
    </Section>
  )

  ctx.add(SettingsPage, {
    id: "codebuddy-quota",
    title: "CodeBuddy",
    icon: "settings-gear",
    render: () => (
      <ctx.ui.SettingsLayout title="CodeBuddy" description="额度刷新、签到、账号与模型映射">
        {error() && (
          <span role="alert" style={{ color: "#ff7a7a", "font-size": "12px", padding: "4px 0" }}>
            {error()}
          </span>
        )}
        {refreshSection()}
        {accountsSection()}
        {mappingSection()}
        {advancedSection()}
      </ctx.ui.SettingsLayout>
    ),
  })
}
