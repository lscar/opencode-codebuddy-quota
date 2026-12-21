import { describe, expect, it } from "bun:test"
import { collectSse, collectSseFromStream, toChatCompletion } from "../../src/server/stream-collect"

const frame = (obj: unknown) => `data: ${JSON.stringify(obj)}\n\n`
const chunk = (delta: unknown, extra: Record<string, unknown> = {}) => ({
  id: "c1", object: "chat.completion.chunk", created: 1, model: "m",
  choices: [{ index: 0, delta, finish_reason: "" }], usage: null, ...extra,
})

describe("collectSse", () => {
  it("concatenates content and reasoning_content across frames", () => {
    const sse = [
      frame(chunk({ role: "assistant", content: "", reasoning_content: "" })),
      frame(chunk({ content: "Hel", reasoning_content: "think " })),
      frame(chunk({ content: "lo", reasoning_content: "ing" })),
      frame(chunk({}, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })),
      'data: [DONE]\n\n',
    ].join("")
    const c = collectSse(sse)
    expect(c.content).toBe("Hello")
    expect(c.reasoning).toBe("think ing")
    expect(c.finishReason).toBe("stop")
  })

  it("merges tool_calls fragments by index", () => {
    const sse = [
      frame(chunk({ tool_calls: [{ index: 0, id: "call_a", type: "function", function: { name: "read", arguments: "" } }] })),
      frame(chunk({ tool_calls: [{ index: 0, function: { arguments: '{"pa' } }] })),
      frame(chunk({ tool_calls: [{ index: 0, function: { arguments: 'th":"x"}' } }] })),
      frame(chunk({ tool_calls: [{ index: 1, id: "call_b", type: "function", function: { name: "write", arguments: "{}" } }] })),
      'data: [DONE]\n\n',
    ].join("")
    const c = collectSse(sse)
    expect(c.toolCalls).toHaveLength(2)
    expect(c.toolCalls[0]).toEqual({ index: 0, id: "call_a", name: "read", arguments: '{"path":"x"}' })
    expect(c.toolCalls[1]).toEqual({ index: 1, id: "call_b", name: "write", arguments: "{}" })
  })

  it("takes the last non-null usage and ignores a null first frame", () => {
    const sse = [
      frame(chunk({ content: "a" })),
      frame(chunk({ content: "b" }, { choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } })),
      'data: [DONE]\n\n',
    ].join("")
    expect(collectSse(sse).usage).toEqual({ prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 })
  })

  it("joins data lines of one event before parsing", () => {
    // One SSE event whose JSON payload is split across two `data:` lines.
    // JSON.parse tolerates the inserted newline, but a naive per-line parser
    // would fail both lines and silently drop the whole frame's content.
    const json = JSON.stringify(chunk({ content: "abcdef" }))
    const cut = json.indexOf('"content"')
    const sse = `data: ${json.slice(0, cut)}\ndata: ${json.slice(cut)}\n\n`
    const c = collectSse(sse)
    expect(c.content).toBe("abcdef")
  })

  it("treats a missing [DONE] as a normal end and skips junk frames", () => {
    const sse = ": keep-alive\n\n" + "event: ping\n\n" + frame(chunk({ content: "ok" }))
    expect(collectSse(sse).content).toBe("ok")
  })
})

describe("toChatCompletion", () => {
  it("renders an OpenAI chat.completion object", () => {
    const out = toChatCompletion(collectSse([
      frame(chunk({ content: "hi", reasoning_content: "r" })),
      frame(chunk({}, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })),
      'data: [DONE]\n\n',
    ].join("")))
    expect(out).toMatchObject({
      object: "chat.completion",
      model: "m",
      choices: [{
        index: 0,
        message: { role: "assistant", content: "hi", reasoning_content: "r" },
        finish_reason: "stop",
      }],
    })
    expect((out.choices as unknown[])[0]).not.toHaveProperty("message.tool_calls")
  })

  it("includes message.tool_calls when present", () => {
    const out = toChatCompletion(collectSse([
      frame(chunk({ tool_calls: [{ index: 0, id: "c", type: "function", function: { name: "f", arguments: "{}" } }] })),
      'data: [DONE]\n\n',
    ].join("")))
    const msg = (out.choices as Array<{ message: Record<string, unknown> }>)[0].message
    expect(msg.tool_calls).toEqual([{ id: "c", type: "function", function: { name: "f", arguments: "{}" } }])
  })
})

describe("collectSseFromStream", () => {
  /** A body whose chunks are produced on demand so a test can see pulls. */
  const pullBody = (chunks: string[], onPull?: (index: number) => void) => {
    let index = 0
    let cancelled = false
    const encoder = new TextEncoder()
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        onPull?.(index)
        if (index >= chunks.length) {
          controller.close()
          return
        }
        controller.enqueue(encoder.encode(chunks[index]!))
        index += 1
      },
      cancel() {
        cancelled = true
      },
    })
    return { body, isCancelled: () => cancelled }
  }

  it("concatenates the whole body when the signal never aborts", async () => {
    const { body } = pullBody(["data: a\n\n", "data: b\n\n", "data: [DONE]\n\n"])
    expect(await collectSseFromStream(body)).toBe("data: a\n\ndata: b\n\ndata: [DONE]\n\n")
  })

  it("reassembles a multi-byte character split across two chunks", async () => {
    const bytes = new TextEncoder().encode("data: 中文\n\n")
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, 8))
        controller.enqueue(bytes.slice(8))
        controller.close()
      },
    })
    expect(await collectSseFromStream(body)).toBe("data: 中文\n\n")
  })

  it("stops pulling and cancels the body once the signal aborts", async () => {
    const controller = new AbortController()
    let reads = 0
    let aborted = 0
    const { body, isCancelled } = pullBody(["data: a\n\n", "data: b\n\n", "data: c\n\n"], () => {
      reads += 1
      // Abort after the first chunk: further chunks must never be requested.
      if (reads === 1) controller.abort()
    })
    await collectSseFromStream(body, { signal: controller.signal, onAbort: () => { aborted += 1 } })
    expect(isCancelled()).toBe(true)
    expect(aborted).toBe(1)
    expect(reads).toBe(1)
  })
})
