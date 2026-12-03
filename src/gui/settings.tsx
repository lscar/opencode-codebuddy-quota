import type { JSX } from "solid-js"
import { createSignal } from "solid-js"
import { SettingsPage } from "@opencode/plugin/gui"
import type { SetupContext } from "@opencode/plugin/gui"
import { CodebuddyQuota } from "../../rpc"
import type { Site } from "../shared"
import { allowedProviders, intervalOptions, parseInterval, toSearchOptions, type SearchOption } from "./settings-logic"

type Ctx = SetupContext<unknown>
type Store = { setRefreshMs(ms: number): void }
type Unmapped = { id: string; name: string }

/**
 * The CodeBuddy settings page: the auto-refresh interval and a picker for models
 * that arrived without a models.dev mapping. Registered from `gui.tsx`'s setup,
 * so it reads the same `store` the capsule uses and can retime it immediately.
 */
export function registerSettings(ctx: Ctx, store: Store): void {
  const rpc = () => ctx.client.rpc(CodebuddyQuota)

  const [minutes, setMinutes] = createSignal(10)
  const [unmapped, setUnmapped] = createSignal<Unmapped[]>([])
  const [options, setOptions] = createSignal<SearchOption[]>([])
  const [expanded, setExpanded] = createSignal<string | null>(null)
  const [done, setDone] = createSignal<Record<string, string>>({})
  const [error, setError] = createSignal<string | null>(null)

  // Fire-and-forget: setup must stay synchronous, so the initial reads resolve
  // into signals later rather than blocking the page's registration.
  void rpc().config({}).then((r) => {
    const v = (r as { refreshMinutes?: number }).refreshMinutes
    if (typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 30) setMinutes(v)
  }).catch(() => { /* keep the default */ })
  const loadProviders = async () => {
    const r = await rpc().listModelsDev({}) as {
      usedProviders?: string[]
      providers?: []
    }
    setOptions(toSearchOptions(r.providers ?? [], allowedProviders(r.usedProviders ?? [])))
  }
  void loadProviders().catch(() => { /* the picker simply offers nothing */ })

  const refreshUnmapped = async (site: Site) => {
    const r = await rpc().listUnmapped({ site }) as { models?: Unmapped[] }
    return r.models ?? []
  }
  // Both sites: a model can be unmapped on either, and the picker does not care
  // which site offered it. De-duplicate by id.
  const loadUnmapped = () => {
    void Promise.all([refreshUnmapped("cn"), refreshUnmapped("intl")])
      .then(([cn, intl]) => {
        const seen = new Set<string>()
        const merged: Unmapped[] = []
        for (const m of [...cn, ...intl]) {
          if (seen.has(m.id)) continue
          seen.add(m.id)
          merged.push(m)
        }
        setUnmapped(merged)
      })
      .catch(() => { /* leave the list empty */ })
  }
  loadUnmapped()

  const changeInterval = async (value: string) => {
    const next = parseInterval(value)
    if (next === null) return
    const r = await rpc().setConfig({ refreshMinutes: next }) as {
      ok?: boolean; refreshMinutes?: number; error?: string | null
    }
    if (r.ok) {
      const applied = r.refreshMinutes ?? next
      setMinutes(applied)
      store.setRefreshMs(applied * 60_000)
      setError(null)
    } else {
      setError(r.error ?? "无法保存刷新间隔")
    }
  }

  const pickMapping = async (id: string) => {
    // The catalog may have arrived after this page first loaded; a click is a
    // good moment to re-read so the picker is never empty for a real model.
    if (options().length === 0) {
      await loadProviders()
    }
    const value = await ctx.dialogs.select({
      title: `选择映射 · ${id}`,
      placeholder: "输入厂商或模型前缀…",
      options: options(),
    })
    if (!value) return
    const { provider, model } = JSON.parse(value) as { provider: string; model: string }
    const r = await rpc().setModelMapping({ codebuddyId: id, provider, model }) as {
      ok?: boolean; error?: string | null
    }
    if (r.ok) {
      setDone({ ...done(), [id]: `${provider}/${model}` })
      setExpanded(null)
      setError(null)
    } else {
      setError(r.error ?? "无法保存映射")
    }
  }

  const Select = ctx.ui.Select
  const Row = ctx.ui.SettingsRow
  const Section = ctx.ui.SettingsSection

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
      {error() && <span>{error()}</span>}
    </Section>
  )

  const mappingSection = (): JSX.Element => (
    <Section
      title="模型映射"
      footer={<span>为未配置 models.dev 映射的模型选择厂商与模型；改动在重启 OpenCode 后生效。</span>}
    >
      {unmapped().length === 0 ? (
        <Row
          title="没有待配置的模型"
          description="服务端下发的模型都已配置映射；若刚登录，先打开一次额度弹窗加载模型，再回来重试"
        >
          <ctx.ui.Button variant="neutral" onClick={loadUnmapped}>
            重新检查
          </ctx.ui.Button>
        </Row>
      ) : (
        unmapped().map((m) => (
          <>
            <Row
              title={`${m.id}${done()[m.id] ? ` · 已配 ${done()[m.id]}（重启生效）` : ""}`}
              description={done()[m.id] ? undefined : "尚未配置 models.dev 映射（当前名称带 * 号）"}
            >
              <ctx.ui.Button
                variant="neutral"
                onClick={() => (expanded() === m.id ? setExpanded(null) : setExpanded(m.id))}
              >
                {expanded() === m.id ? "收起" : "选择映射"}
              </ctx.ui.Button>
            </Row>
            {expanded() === m.id && (
              <Row
                title="选择厂商与模型"
                description="按厂商名或模型名前缀搜索"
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
        {intervalSection()}
        {mappingSection()}
      </ctx.ui.SettingsLayout>
    ),
  })
}
