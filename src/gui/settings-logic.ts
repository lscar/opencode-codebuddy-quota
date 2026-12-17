/**
 * Pure helpers for the settings page, kept out of the JSX so they can be tested
 * without a DOM (the repo has no jsdom/happy-dom, matching `dialog-helpers`).
 */

/**
 * Serialise async writes so a stale response cannot land after a newer one.
 * Each task runs on the settled tail of the previous one; a rejection does not
 * stop later tasks, because each write is independent. The caller still gets
 * the real promise so it can report failures.
 */
export function makeConfigQueue(): <T>(run: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve()
  return (run) => {
    const next = tail.then(run, run)
    tail = next.catch(() => { /* the caller handles the error */ })
    return next
  }
}

/**
 * Server write errors are English strings. Map the known ones to Chinese for
 * display; anything unrecognised falls back to a caller-supplied Chinese copy
 * so raw English never reaches the user.
 */
export function toChineseError(raw: string | null | undefined, fallback: string): string {
  const known: Record<string, string> = {
    "settings editing is unavailable": "设置编辑不可用",
    "codebuddyId is required": "缺少模型标识",
    "codebuddyId and a boolean excluded are required": "过滤参数不完整",
    "codebuddyId, provider and model are all required": "模型标识、厂商与模型均不能为空",
    "refresh_minutes must be an integer from 1 to 30": "刷新间隔须为 1 到 30 的整数",
    "overwrite_config must be a boolean": "覆盖配置开关须为布尔值",
    "auto_checkin must be a boolean": "签到开关须为布尔值",
    "active account cannot be removed": "当前账号不可删除，请先切换到其他账号",
    "no such account": "账号不存在",
    "could not write the config": "写入配置失败",
    "cannot read config file": "无法读取配置文件",
    "config file is not valid JSON": "配置文件不是有效的 JSON",
    "config file is not a JSON object": "配置文件不是 JSON 对象",
  }
  return (raw && known[raw]) || fallback
}

/**
 * Decide which values the settings controls should show after a setConfig
 * response. On success the requested values are authoritative; on failure the
 * server's disk snapshot is. A missing field keeps the previous value so a
 * partial response never invents a state the disk does not hold.
 */
export function applyWriteResult(
  current: { refreshMinutes: number; overwrite: boolean },
  response: { ok?: boolean; refreshMinutes?: number; overwrite_config?: boolean },
  requested: { refreshMinutes?: number; overwrite_config?: boolean },
): { refreshMinutes: number; overwrite: boolean } {
  if (response.ok) {
    return {
      refreshMinutes: response.refreshMinutes ?? requested.refreshMinutes ?? current.refreshMinutes,
      overwrite: response.overwrite_config ?? requested.overwrite_config ?? current.overwrite,
    }
  }
  return {
    refreshMinutes: response.refreshMinutes ?? current.refreshMinutes,
    overwrite: response.overwrite_config ?? current.overwrite,
  }
}

/**
 * Actions offered for an account in the settings "manage accounts" flow. The
 * backend refuses to delete the active account, so an active account gets an
 * explanatory entry instead of a working `remove` action — the feature stays
 * visible and the reason is shown, without ever sending a doomed delete RPC.
 */
export function accountActionOptions(isActive: boolean): Array<{ title: string; value: string; description?: string }> {
  const base = [
    { title: "重命名", value: "rename" },
    { title: "清除别名", value: "clear" },
  ]
  if (isActive) {
    return [
      ...base,
      { title: "删除账号（当前账号不可删）", value: "remove-disabled", description: "请先切换到其他账号再删除" },
    ]
  }
  return [...base, { title: "删除账号", value: "remove" }]
}

/** The refresh-interval choices offered in the select. */
export const intervalOptions = (): Array<{ value: string; label: string }> =>
  ["5", "10", "15", "20", "30"].map((value) => ({ value, label: `${value} 分钟` }))

/** A select value back to its minute count, or null when it is not one of the choices. */
export function parseInterval(value: string | undefined): number | null {
  if (!value) return null
  const n = Number(value)
  return Number.isInteger(n) && n >= 1 && n <= 30 ? n : null
}

export interface SearchOption {
  title: string
  value: string
  description: string
  group: string
}

export type AccountWithSite = { id: string; label: string; site: "cn" | "intl" }

/** Narrow the account list to one site for the per-site account manager. */
export function accountsForSite(
  sites: readonly { site: "cn" | "intl"; accounts: readonly { id: string; label: string }[] }[],
  site: "cn" | "intl",
): AccountWithSite[] {
  return (sites.find((s) => s.site === site)?.accounts ?? []).map((a) => ({ ...a, site }))
}

/** One-line summary of a site's accounts, with the active one marked. Long labels are clipped. */
export function accountSummary(info: {
  accounts: readonly { id: string; label: string }[]
  activeId: string | null
}): string {
  if (info.accounts.length === 0) return "未登录"
  const labels = info.accounts.map((a) => (a.id === info.activeId ? `${a.label}（当前）` : a.label))
  const text = `${labels.length} 个账号 · ${labels.join("、")}`
  return text.length > 80 ? `${text.slice(0, 79)}…` : text
}

export interface ProviderModels {
  id: string
  models: Array<{ id: string; name: string }>
}

/**
 * The providers the picker offers. The models.dev catalog carries 330+
 * providers — most are aggregators (openrouter, nano-gpt, …) a CodeBuddy model
 * can never map to. Offering all of them (~10k options) made the picker's search
 * visibly lag, so it shows only these, plus any provider the user has already
 * mapped to (see `allowedProviders`).
 *
 * The first eleven are the ones `config.default.json` actually maps to; the rest
 * are common vendors a new CodeBuddy model is likely to belong to. Every entry
 * here must exist in models.dev — a missing one would render an empty group.
 */
export const OFFICIAL_PROVIDERS: readonly string[] = [
  "deepseek", "google", "minimax-cn", "moonshotai", "openai", "stepfun",
  "tencent-token-plan", "tencent-tokenhub", "xai", "xiaomi", "zhipuai",
  "anthropic", "alibaba", "meta", "mistral", "nvidia",
]

/** The providers to show: the official set unioned with any the user already uses. */
export function allowedProviders(extra: Iterable<string> = []): Set<string> {
  return new Set([...OFFICIAL_PROVIDERS, ...extra])
}

/**
 * Flatten the models.dev catalog into the searchable options `ctx.dialogs.select`
 * takes. `title` and `description` are the model id and the provider id, because
 * the host searches both — typing a provider name finds all its models, and
 * typing a model prefix finds it across providers. `value` is a JSON string the
 * caller parses back into the `{ provider, model }` mapping to write.
 *
 * `allowed` narrows the list to the providers worth offering; without it every
 * provider is included (useful in tests). The page passes `allowedProviders(...)`
 * so the picker holds hundreds of options, not ten thousand.
 */
export function toSearchOptions(
  providers: readonly ProviderModels[],
  allowed?: ReadonlySet<string>,
): SearchOption[] {
  const out: SearchOption[] = []
  for (const provider of providers) {
    if (allowed && !allowed.has(provider.id)) continue
    for (const model of provider.models) {
      out.push({
        title: model.id,
        value: JSON.stringify({ provider: provider.id, model: model.id }),
        description: provider.id,
        group: provider.id,
      })
    }
  }
  return out
}
