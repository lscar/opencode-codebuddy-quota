export interface CollectedToolCall {
  index: number
  id: string
  name: string
  arguments: string
}

export interface CollectedCompletion {
  id: string
  model: string
  created: number
  content: string
  reasoning: string
  toolCalls: CollectedToolCall[]
  finishReason: string | null
  usage: Record<string, unknown> | null
}

/**
 * Fold an SSE chat-completion stream into one object. Events are reassembled
 * before parsing: a `data:` line may arrive split across network chunks, and a
 * per-line parser would silently drop half a tool-call's arguments.
 */
export function collectSse(text: string): CollectedCompletion {
  let id = ""
  let model = ""
  let created = 0
  let content = ""
  let reasoning = ""
  let finishReason: string | null = null
  let usage: Record<string, unknown> | null = null
  const toolCalls = new Map<number, CollectedToolCall>()

  for (const event of text.split("\n\n")) {
    const dataLines: string[] = []
    for (const line of event.split("\n")) {
      if (!line.startsWith("data:")) continue
      let payload = line.slice("data:".length)
      // SSE allows exactly one optional space after the colon.
      if (payload.startsWith(" ")) payload = payload.slice(1)
      dataLines.push(payload)
    }
    if (dataLines.length === 0) continue

    // Multiple data lines belong to one event and are joined with a newline;
    // a lone [DONE] line is only a termination marker.
    const payload = dataLines.join("\n").trim()
    if (!payload || payload === "[DONE]") continue

    let parsed: unknown
    try {
      parsed = JSON.parse(payload)
    } catch {
      // Keep-alive comments and malformed frames must not abort collection.
      continue
    }
    if (!parsed || typeof parsed !== "object") continue
    const chunk = parsed as Record<string, unknown>

    if (typeof chunk.id === "string") id = chunk.id
    if (typeof chunk.model === "string") model = chunk.model
    if (typeof chunk.created === "number") created = chunk.created
    // usage and finish_reason commonly arrive only in a late frame, so keep
    // overwriting with each non-empty value rather than trusting the first.
    if (chunk.usage && typeof chunk.usage === "object") {
      usage = chunk.usage as Record<string, unknown>
    }

    const choices = Array.isArray(chunk.choices) ? chunk.choices : []
    for (const choice of choices) {
      if (!choice || typeof choice !== "object") continue
      const c = choice as Record<string, unknown>
      if (typeof c.finish_reason === "string" && c.finish_reason !== "") {
        finishReason = c.finish_reason
      }
      const delta = c.delta
      if (!delta || typeof delta !== "object") continue
      const d = delta as Record<string, unknown>
      if (typeof d.content === "string") content += d.content
      if (typeof d.reasoning_content === "string") reasoning += d.reasoning_content

      if (Array.isArray(d.tool_calls)) {
        for (const part of d.tool_calls) {
          if (!part || typeof part !== "object") continue
          const tc = part as Record<string, unknown>
          const index = typeof tc.index === "number" ? tc.index : 0
          const collected = toolCalls.get(index) ?? { index, id: "", name: "", arguments: "" }
          // Fragments arrive across frames; appending preserves the full value.
          if (typeof tc.id === "string") collected.id += tc.id
          const fn = tc.function
          if (fn && typeof fn === "object") {
            const f = fn as Record<string, unknown>
            if (typeof f.name === "string") collected.name += f.name
            if (typeof f.arguments === "string") collected.arguments += f.arguments
          }
          toolCalls.set(index, collected)
        }
      }
    }
  }

  return {
    id,
    model,
    created,
    content,
    reasoning,
    toolCalls: [...toolCalls.values()].sort((a, b) => a.index - b.index),
    finishReason,
    usage,
  }
}

/**
 * Read an SSE body chunk by chunk instead of buffering it with `text()`.
 *
 * A non-streaming client that disconnects mid-completion would otherwise still
 * have the whole answer generated and billed to its quota, so `signal` is
 * checked before every chunk and the body is cancelled on abort. The decoder
 * streams so a multi-byte character split across two chunks is not mangled.
 * `onAbort` is invoked before the cancellation so the caller can close the
 * client response (a cancel alone can leave the reader's loop unresolved).
 */
export async function collectSseFromStream(
  body: ReadableStream<Uint8Array>,
  opts: { signal?: AbortSignal; onAbort?: () => void } = {},
): Promise<string> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let text = ""
  for (;;) {
    if (opts.signal?.aborted) {
      opts.onAbort?.()
      await reader.cancel().catch(() => {})
      return text
    }
    const { done, value } = await reader.read()
    if (done) break
    if (value) text += decoder.decode(value, { stream: true })
  }
  return text + decoder.decode()
}

/** Render the collected stream as a single OpenAI `chat.completion` object. */
export function toChatCompletion(collected: CollectedCompletion): Record<string, unknown> {
  const message: Record<string, unknown> = {
    role: "assistant",
    content: collected.content,
    reasoning_content: collected.reasoning,
  }
  if (collected.toolCalls.length > 0) {
    message.tool_calls = collected.toolCalls.map((tc) => ({
      id: tc.id,
      type: "function",
      function: { name: tc.name, arguments: tc.arguments },
    }))
  }
  return {
    id: collected.id,
    object: "chat.completion",
    created: collected.created,
    model: collected.model,
    choices: [{ index: 0, message, finish_reason: collected.finishReason }],
    usage: collected.usage,
  }
}
