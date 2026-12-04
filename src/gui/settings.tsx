import type { JSX } from "solid-js"
import { createSignal } from "solid-js"
import { SettingsPage } from "@opencode/plugin/gui"
import type { SetupContext } from "@opencode/plugin/gui"
import { CodebuddyQuota } from "../../rpc"
import { allowedProviders, applyWriteResult, intervalOptions, makeConfigQueue, parseInterval, toChineseError, toSearchOptions, type SearchOption } from "./settings-logic"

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
  const [models, setModels] = createSignal<ModelItem[]>([])
  const [options, setOptions] = createSignal<SearchOption[]>([])
  const [expanded, setExpanded] = createSignal<string | null>(null)
  const [done, setDone] = createSignal<Record<string, string>>({})
  const [error, setError] = createSignal<string | null>(null)
  // One in-flight write per model: a second toggle before the first resolves
  // would otherwise arrive out of order and desync the switch from the config.
  const writing = new Set<string>()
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
    const v = r as { refreshMinutes?: number; overwrite_config?: boolean }
    if (typeof v.refreshMinutes === "number" && Number.isInteger(v.refreshMinutes)
        && v.refreshMinutes >= 1 && v.refreshMinutes <= 30) setMinutes(v.refreshMinutes)
    if (typeof v.overwrite_config === "boolean") setOverwrite(v.overwrite_config)
  }).catch(() => { /* keep the defaults */ })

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

  const writeExcluded = async (m: ModelItem, excluded: boolean) => {
    if (writing.has(m.id)) return
    writing.add(m.id)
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

  const intervalSection = (): JSX.Element => (
    <Section title="刷新">
      <Row title="自动刷新间隔" description="后台拉取额度的频率，1–30 分钟；改动立即生效">
        <Select
          label="自动刷新间隔"
          options={intervalOptions()}
          value={String(minutes())}
          onChange={changeInterval}
        />
      </Row>
      <Row
        title="升级时覆盖配置"
        description="开启后，插件版本升级会把配置文件重置为默认值，抹掉此处保存的映射与过滤改动；请谨慎开启"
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

  const mappingSection = (): JSX.Element => (
    <Section
      title="模型"
      footer={
        <ul style={{ margin: "0", padding: "0 0 0 18px", "line-height": "1.7" }}>
          <li>列出上游下发且当前可用的全部模型，按名称升序排列</li>
          <li>过滤开关写入 excluded_models，被过滤的模型不会加入本地 provider</li>
          <li>所有模型均可编辑映射（修改后重启 OpenCode 生效）</li>
        </ul>
      }
    >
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
        models().map((m) => (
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
                description="按厂商名或模型名前缀搜索；所有模型均可编辑"
              >
                <ctx.ui.Button variant="contrast" onClick={() => void pickMapping(m.id)}>
                  打开搜索…
                </ctx.ui.Button>
              </Row>
            )}
          </>
        ))
      )}
    </Section>
  )

  ctx.add(SettingsPage, {
    id: "codebuddy-quota",
    title: "CodeBuddy",
    icon: "settings-gear",
    render: () => (
      <ctx.ui.SettingsLayout title="CodeBuddy" description="凭据与刷新、模型映射设置">
        {error() && (
          <span role="alert" style={{ color: "#ff7a7a", "font-size": "12px", padding: "4px 0" }}>
            {error()}
          </span>
        )}
        {intervalSection()}
        {mappingSection()}
      </ctx.ui.SettingsLayout>
    ),
  })
}
