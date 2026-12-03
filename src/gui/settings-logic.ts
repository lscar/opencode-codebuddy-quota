/**
 * Pure helpers for the settings page, kept out of the JSX so they can be tested
 * without a DOM (the repo has no jsdom/happy-dom, matching `dialog-helpers`).
 */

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
