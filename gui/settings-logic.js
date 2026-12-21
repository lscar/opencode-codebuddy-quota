// Pure logic for the CodeBuddy settings page, shared by gui/settings.js and
// tests. Kept in CommonJS because the host loads GUI plugins without a bundler.

/** Serialise async writes so a stale response cannot land after a newer one. */
function makeConfigQueue() {
  let tail = Promise.resolve()
  return (run) => {
    const next = tail.then(run, run)
    tail = next.catch(() => { /* the caller handles the error */ })
    return next
  }
}

const KNOWN_ERRORS = {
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

/** Map known English server errors to Chinese; unknown errors use the caller's fallback. */
function toChineseError(raw, fallback) {
  return (raw && KNOWN_ERRORS[raw]) || fallback
}

/**
 * Decide which values the controls show after a setConfig response: on success
 * the requested values are authoritative, on failure the server snapshot is.
 * A missing field keeps the previous value.
 */
function applyWriteResult(current, response, requested) {
  const cur = current || { refreshMinutes: 10, overwrite: false }
  const res = response || {}
  const req = requested || {}
  if (res.ok) {
    return {
      refreshMinutes: res.refreshMinutes !== undefined ? res.refreshMinutes : req.refreshMinutes !== undefined ? req.refreshMinutes : cur.refreshMinutes,
      overwrite: res.overwrite_config !== undefined ? res.overwrite_config : req.overwrite_config !== undefined ? req.overwrite_config : cur.overwrite,
    }
  }
  return {
    refreshMinutes: res.refreshMinutes !== undefined ? res.refreshMinutes : cur.refreshMinutes,
    overwrite: res.overwrite_config !== undefined ? res.overwrite_config : cur.overwrite,
  }
}

/** Options for the "manage accounts" second picker; active accounts get a non-executing hint. */
function accountActionOptions(isActive) {
  const base = [
    { title: "重命名", value: "rename" },
    { title: "清除别名", value: "clear" },
  ]
  if (isActive) {
    return [...base, { title: "删除账号（当前账号不可删）", value: "remove-disabled", description: "请先切换到其他账号再删除" }]
  }
  return [...base, { title: "删除账号", value: "remove" }]
}

/** The refresh-interval choices offered in the select. */
function intervalOptions() {
  return ["5", "10", "15", "20", "30"].map((value) => ({ value, label: `${value} 分钟` }))
}

/** A select value back to its minute count, or null when it is not one of the choices. */
function parseInterval(value) {
  if (!value) return null
  const n = Number(value)
  return Number.isInteger(n) && n >= 1 && n <= 30 ? n : null
}

/** Narrow the account list to one site for the per-site account manager. */
function accountsForSite(sites, site) {
  const info = (sites || []).find((s) => s.site === site)
  const list = info && Array.isArray(info.accounts) ? info.accounts : []
  return list.map((a) => ({ id: a.id, label: a.label, site }))
}

/** One-line summary of a site's accounts with the active one marked; long lists are clipped. */
function accountSummary(info) {
  const accounts = info && Array.isArray(info.accounts) ? info.accounts : []
  if (accounts.length === 0) return "未登录"
  const labels = accounts.map((a) => (a.id === info.activeId ? `${a.label}（当前）` : a.label))
  const text = `${labels.length} 个账号 · ${labels.join("、")}`
  return text.length > 80 ? `${text.slice(0, 79)}…` : text
}

const OFFICIAL_PROVIDERS = [
  "deepseek", "google", "minimax-cn", "moonshotai", "openai", "stepfun",
  "tencent-token-plan", "tencent-tokenhub", "xai", "xiaomi", "zhipuai",
  "anthropic", "alibaba", "meta", "mistral", "nvidia",
]

/** Kept until Task 5 removes the old Dialog.SelectAsync picker. */
function allowedProviders(extra) {
  return new Set([...OFFICIAL_PROVIDERS, ...(extra || [])])
}

/** Kept until Task 5 replaces the picker with the indexed dialog. */
function toSearchOptions(providers, allowed) {
  const out = []
  for (const provider of providers || []) {
    if (allowed && !allowed.has(provider.id)) continue
    for (const model of provider.models || []) {
      out.push({
        label: model.id,
        value: JSON.stringify({ provider: provider.id, model: model.id }),
        description: provider.id,
        group: provider.id,
      })
    }
  }
  return out
}

/**
 * Bucket the settings models by their models.dev vendor display name. Models
 * without a mapping have no vendor and go into a trailing "未映射" group; a
 * trailing group keeps the mapped vendors together for quick scanning.
 */
function groupModels(models) {
  const groups = new Map()
  for (const m of models || []) {
    const name = m.providerName || "未映射"
    let group = groups.get(name)
    if (!group) {
      group = { name, models: [], unmapped: name === "未映射" }
      groups.set(name, group)
    }
    group.models.push(m)
  }
  const out = [...groups.values()]
  const unmapped = out.filter((g) => g.unmapped)
  const mapped = out.filter((g) => !g.unmapped)
  mapped.sort((a, b) => a.name.localeCompare(b.name))
  for (const group of out) group.models.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return [...mapped, ...unmapped]
}

module.exports = {
  makeConfigQueue,
  toChineseError,
  applyWriteResult,
  accountActionOptions,
  intervalOptions,
  parseInterval,
  accountsForSite,
  accountSummary,
  OFFICIAL_PROVIDERS,
  allowedProviders,
  toSearchOptions,
  groupModels,
}
