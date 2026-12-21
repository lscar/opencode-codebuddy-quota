// Searchable model-mapping dialog for the settings page. The host's
// Dialog.SelectAsync owns its own filtering over a static option list, which
// cannot hold an index or scale to the whole models.dev catalog, so this
// dialog keeps a compact in-memory index and renders only visible rows.

const MAX_RESULTS = 2000

/**
 * Flatten the catalog payload into items with a normalized token list, once,
 * so every keystroke only scans precomputed strings.
 */
function createModelIndex(providers) {
  const items = []
  for (const provider of providers || []) {
    for (const model of provider.models || []) {
      const item = {
        provider: provider.id,
        providerId: provider.id,
        model: model.id,
        modelName: model.name,
        providerName: provider.name || provider.id,
      }
      item.tokens = `${item.providerName} ${item.providerId} ${item.model} ${item.modelName}`
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean)
      item.modelLower = item.model.toLowerCase()
      item.providerLower = item.providerName.toLowerCase()
      items.push(item)
    }
  }
  const byName = (a, b) =>
    (a.providerName < b.providerName ? -1 : a.providerName > b.providerName ? 1 : 0) ||
    (a.model < b.model ? -1 : a.model > b.model ? 1 : 0)
  const sorted = [...items].sort(byName)

  function all() {
    return sorted
  }

  function search(query) {
    const q = String(query || "").toLowerCase().trim()
    if (!q) return sorted
    const terms = q.split(/\s+/).filter(Boolean)
    const hits = []
    for (const item of items) {
      // Every term must match some token's prefix; this is a cheap prefix
      // index rather than substring scanning, so 11k rows stay responsive.
      let ok = true
      for (const term of terms) {
        if (!item.tokens.some((token) => token.startsWith(term))) {
          ok = false
          break
        }
      }
      if (ok) hits.push(item)
    }
    hits.sort((a, b) => {
      const aModel = a.modelLower.startsWith(terms[0]) ? 0 : 1
      const bModel = b.modelLower.startsWith(terms[0]) ? 0 : 1
      if (aModel !== bModel) return aModel - bModel
      const aProvider = a.providerLower.startsWith(terms[0]) ? 0 : 1
      const bProvider = b.providerLower.startsWith(terms[0]) ? 0 : 1
      if (aProvider !== bProvider) return aProvider - bProvider
      return byName(a, b)
    })
    return hits.length > MAX_RESULTS ? hits.slice(0, MAX_RESULTS) : hits
  }

  return { all, search }
}

/**
 * Register the picker dialog. Returns a controller the settings page uses to
 * load the catalog once and open the dialog with a per-model callback.
 */
function registerModelPicker(ctx, deps) {
  const { ui, Dialog, rpc, repaint } = deps
  let catalog = null
  let index = null
  let loading = null
  let results = []
  let version = 0
  let scrollToIndex = 0
  let onPick = null
  let currentId = ""

  // Create the editor during setup, not lazily on open: the host binds a field
  // to the n-th editor a setup creates, so a late one would not be the field's
  // content and typing into it would not register.
  const editor = ctx.CreateEditor("")

  // Render reads only the cached results snapshot. Recomputing the search in
  // render would run it ~31 times per frame (count + rowKey + renderRow for each
  // visible row) and blow the host's 250ms watchdog on an 11k-item catalog. The
  // search runs exactly once per keystroke in the editor.Changed handler below.
  const resultsFor = () => results

  if (editor.Changed && typeof editor.Changed.Connect === "function") {
    editor.Changed.Connect(() => {
      results = index ? index.search(editor.Text()) : []
      scrollToIndex = 0
      version += 1
      repaint()
    })
  }

  const load = () => {
    if (catalog) return Promise.resolve(catalog)
    if (loading) return loading
    loading = rpc("listModelsDev", {})
      .then((payload) => {
        catalog = payload || { catalogStatus: "unreadable", providers: [] }
        index = createModelIndex(catalog.providers)
        results = index.all()
        version += 1
        repaint()
        return catalog
      })
      .finally(() => {
        loading = null
      })
    return loading
  }

  const open = (opts) => {
    currentId = opts.codebuddyId || ""
    onPick = opts.onPick
    editor.SetText("")
    results = index ? index.search("") : []
    scrollToIndex = 0
    version += 1
    repaint()
    Dialog.Open("model-picker")
    // Put the caret in the search field so the user can type immediately.
    if (typeof editor.Focus === "function") editor.Focus()
    // Share the catalog load with the settings page: a failed or still-pending
    // load must not block opening the dialog, but a successful one fills it in.
    void load().catch(() => {})
  }

  ctx.AddDialog({
    id: "model-picker",
    title: "选择映射",
    render: (view) =>
      view.Memo("model-picker", version, () => {
        // Read the cached snapshot once per render. The row callbacks close over
        // this stable array instead of re-searching (~31 times per frame).
        const results = resultsFor()
        return ui.col({ key: "picker-root", w: "full", gap: 0, px: 16 }, [
          ui.dialogHeader({ key: "header", title: `选择映射 · ${currentId}`, closeLabel: "关闭" }),
          ui.field({
            key: "search",
            editor,
            w: "full",
            placeholder: "输入厂商名或模型名前缀…",
            icon: "search",
            clearable: true,
            focusDown: "results",
          }),
          ui.text(
            `${results.length} 个结果 · 全部 ${index ? index.all().length : 0} 个模型`,
            { key: "count", size: 11, color: "text-weaker", mt: 4, mb: 6 },
          ),
          results.length === 0
            ? ui.text("没有匹配的模型，换个关键词试试", {
                key: "empty",
                size: 12,
                color: "text-weaker",
                py: 18,
              })
            : ui.virtualList({
                key: "results",
                count: results.length,
                estimatedRowHeight: 34,
                version,
                // Presence + layout animations give the list the same soft feel
                // as the capsule: rows fade/slide in and reflow smoothly.
                enter: "fade slide-up",
                layout: true,
                rowKey: (i) => results[i] ? `${results[i].providerId}/${results[i].model}` : `row-${i}`,
                scrollToIndex,
                renderRow: (i) => {
                  const item = results[i]
                  if (!item) return ui.box({ key: `empty-${i}` }, [])
                  const chosen = { provider: item.providerId, model: item.model }
                  return ui.row(
                    {
                      key: `row-${item.providerId}-${item.model}`,
                      w: "full",
                      gap: 8,
                      align: "center",
                      px: 10,
                      py: 7,
                      radius: 8,
                      hover: "surface-hover",
                      // Seconds, not ms: the host rejects values above 60.
                      hoverTransition: 0.12,
                      pressScale: 0.98,
                      bounce: true,
                      onPress: () => {
                        const cb = onPick
                        onPick = null
                        Dialog.Close("model-picker")
                        if (cb) cb(chosen)
                      },
                    },
                    [
                      ui.text(item.providerId, { key: "pv", size: 10, color: "text-weak" }),
                      ui.text(item.model, { key: "model", size: 12, weight: "semibold", color: "text-strong" }),
                      ui.text(item.providerName, { key: "vendor", size: 11, color: "text-weaker" }),
                    ],
                  )
                },
              }),
        ])
      }),
    onDismiss: () => {
      onPick = null
      if (editor) editor.SetText("")
    },
  })

  return {
    load,
    state: () => catalog,
    open,
    // Allow the settings page to wire the editor signal once the editor exists.
    refresh: () => {
      version += 1
      repaint()
    },
  }
}

module.exports = { createModelIndex, registerModelPicker }
