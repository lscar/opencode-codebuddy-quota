import type { CatalogModel } from "./catalog"
import type { QuotaConfig } from "./config"
import { resolveCost, vendorEfforts, type ModelCost, type ModelsDevCatalog } from "./pricing"

/**
 * Turns the CodeBuddy catalog into the shape a provider needs: models minus the
 * user's exclusions, priced and renamed, with unmapped models kept but starred
 * so the picker shows which entries have no trusted price yet.
 */

export interface ImportedModel {
  id: string
  name: string
  cost: ModelCost[]
  limit: { context: number; output: number }
  imageInput: boolean
  efforts: readonly string[]
  defaultEffort: string | null
}

export interface BuildModelsDeps {
  catalog: readonly CatalogModel[]
  config: QuotaConfig
  modelsDev: ModelsDevCatalog | null
  log: (message: string) => void
}

/**
 * One size for every model, regardless of what either the server or models.dev
 * declares. CodeBuddy bills the same credits per token whatever the model's
 * nominal window, so per-model limits only made the picker lie about capacity.
 * The user can override the window in codebuddy-quota.json; a hand-edited or
 * stale config object falls back to the shipped defaults rather than producing
 * nonsensical limits.
 */
function limitFor(config: QuotaConfig): { context: number; output: number } {
  const contextK = config.model_context_k
  const outputK = config.model_output_k
  const valid =
    Number.isInteger(contextK) && contextK >= 1 && contextK <= 20_000 &&
    Number.isInteger(outputK) && outputK >= 1 && outputK <= 20_000 &&
    outputK <= contextK
  return valid
    ? { context: contextK * 1000, output: outputK * 1000 }
    : { context: 500_000, output: 64_000 }
}

/**
 * The catalog declares `Hy4 flash` twice (free and paid) and `Hy4` once. Only
 * where names collide *after* exclusions are applied does the credit factor get
 * appended, so a model that happens to be unique keeps its clean name.
 *
 * A colliding model whose factor the server never declared keeps its bare name
 * rather than rendering "Hy4 flash(undefined)".
 */
function dedupeNames(models: readonly ImportedModel[], credits: ReadonlyMap<string, number | null>): ImportedModel[] {
  const counts = new Map<string, number>()
  for (const model of models) counts.set(model.name, (counts.get(model.name) ?? 0) + 1)

  return models.map((model) => {
    if ((counts.get(model.name) ?? 0) < 2) return model
    // catalog.ts may already have appended a credit label; never stack a second.
    // Tolerate case/space variants. Known limit: an upstream name that genuinely
    // ends in "(xN)" would be skipped here too — acceptable while catalog.ts is
    // the only producer of such labels and marks them this way.
    if (/\(\s*[xX]\s*[\d.]+\)\s*$/.test(model.name)) return model

    const factor = credits.get(model.id)
    if (factor === null || factor === undefined) return model
    return { ...model, name: `${model.name}(x${factor.toFixed(2)})` }
  })
}

/**
 * The catalog models that have no models.dev mapping and are not excluded, with
 * the catalog's own (unstarred) names. The settings page offers to map these;
 * `buildModels` marks the same set with a `*`. An excluded model is dropped from
 * both — mapping one would never take effect, so offering it would mislead.
 * Both read `Object.hasOwn` so a model id that collides with an
 * `Object.prototype` key ("constructor") is never mistaken for mapped.
 */
export function unmappedModels(
  catalog: readonly CatalogModel[],
  config: QuotaConfig,
): Array<{ id: string; name: string }> {
  const excluded = new Set(config.excluded_models)
  return catalog
    .filter((model) => !excluded.has(model.id) && !Object.hasOwn(config.models, model.id))
    .map((model) => ({ id: model.id, name: model.name }))
}

export function buildModels(deps: BuildModelsDeps): readonly ImportedModel[] {
  const { config, modelsDev, log } = deps
  const excluded = new Set(config.excluded_models)
  const limit = limitFor(config)

  // A model the user has not mapped is still offered: a new CodeBuddy model is
  // usable before anyone writes a models.dev mapping for it. It stays unpriced
  // unless upstream marks it free, and gets a `*` after naming so the gap is
  // visible in the picker.
  const kept: CatalogModel[] = []
  for (const model of deps.catalog) {
    if (excluded.has(model.id)) continue
    if (!Object.hasOwn(config.models, model.id)) {
      log(`${model.id} has no models entry in codebuddy-quota.json; offering it with a * suffix`)
    }
    kept.push(model)
  }

  const built = kept.map<ImportedModel>((model) => {
    // `in`/truthiness would treat Object.prototype keys ("constructor") as
    // mappings for a model id that happens to collide with them.
    const mapping = Object.hasOwn(config.models, model.id) ? config.models[model.id] : undefined
    // Vendor levels win over whatever the gateway advertises. A model models.dev
    // knows nothing about keeps the server's levels rather than losing the
    // ability to reason at all.
    const vendor = vendorEfforts(mapping, modelsDev)
    const efforts = vendor ? vendor.efforts : model.efforts
    const defaultEffort = vendor
      ? // The vendor's own pick wins; without one, the gateway's if it exists in
        // the vendor table, else the heaviest level so a selection is valid.
        vendor.defaultEffort ??
        (vendor.efforts.includes(model.defaultEffort ?? "")
          ? model.defaultEffort
          : vendor.efforts[vendor.efforts.length - 1])
      : model.defaultEffort

    return {
      id: model.id,
      name: model.name,
      cost: resolveCost(model, mapping, modelsDev, log),
      limit,
      imageInput: model.imageInput,
      efforts,
      defaultEffort,
    }
  })

  const credits = new Map(kept.map((model) => [model.id, model.credits]))
  // Sorted by id so the picker is stable no matter what order the server sends.
  const sorted = [...built].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  // Star after de-duplication so the marker stays the final character even when
  // a name collision added a credit suffix.
  return dedupeNames(sorted, credits).map((model) =>
    Object.hasOwn(config.models, model.id) ? model : { ...model, name: `${model.name}*` },
  )
}
