import { describe, expect, it } from "bun:test"
import { normalizeUpstreamError } from "./openai-error"

const json = "application/json; charset=utf-8"

describe("normalizeUpstreamError", () => {
  it("rewrites a CodeBuddy error into an OpenAI envelope keeping code and request id", () => {
    const body = JSON.stringify({
      code: 6004,
      msg: "usage exceeds frequency limit, but don't worry, your usage will reset at 2026-12-02 10:59:46 UTC+8",
      requestId: "18b3c15eb153ee4019f0934561f998d1",
    })
    expect(JSON.parse(normalizeUpstreamError(429, json, body) as string)).toEqual({
      error: {
        message: "usage exceeds frequency limit, but don't worry, your usage will reset at 2026-12-02 10:59:46 UTC+8",
        type: "rate_limit_exceeded",
        code: "6004",
        request_id: "18b3c15eb153ee4019f0934561f998d1",
      },
    })
  })

  it("maps status codes to OpenAI error types", () => {
    const body = JSON.stringify({ code: 1, msg: "x" })
    const typeOf = (status: number) => JSON.parse(normalizeUpstreamError(status, json, body) as string).error.type
    expect(typeOf(401)).toBe("authentication_error")
    expect(typeOf(403)).toBe("authentication_error")
    expect(typeOf(402)).toBe("insufficient_quota")
    expect(typeOf(429)).toBe("rate_limit_exceeded")
    expect(typeOf(500)).toBe("api_error")
    expect(typeOf(503)).toBe("api_error")
    expect(typeOf(400)).toBe("invalid_request_error")
    expect(typeOf(418)).toBe("invalid_request_error")
  })

  it("omits request_id and keeps a string code when the upstream sends them that way", () => {
    const parsed = JSON.parse(normalizeUpstreamError(400, json, JSON.stringify({ code: "invalid_input", msg: "x" })) as string)
    expect(parsed.error).toEqual({ message: "x", type: "invalid_request_error", code: "invalid_input" })
  })

  it("accepts a structured +json media type but not a lookalike", () => {
    const problem = normalizeUpstreamError(429, "application/problem+json", JSON.stringify({ code: 1, msg: "x" }))
    expect(JSON.parse(problem as string).error.message).toBe("x")
    expect(normalizeUpstreamError(429, "application/jsonp", JSON.stringify({ code: 1, msg: "x" }))).toBeNull()
  })

  it("prefers msg over a non-object error field", () => {
    const parsed = JSON.parse(
      normalizeUpstreamError(500, json, JSON.stringify({ error: "upstream text", msg: "real reason" })) as string,
    )
    expect(parsed.error).toEqual({ message: "real reason", type: "api_error" })
  })

  it("leaves anything that is not a rewrite candidate untouched", () => {
    const untouched = [
      normalizeUpstreamError(429, json, JSON.stringify({ error: { message: "already openai" } })),
      normalizeUpstreamError(400, json, JSON.stringify({ code: 400 })),
      normalizeUpstreamError(400, json, JSON.stringify({ code: 400, msg: "   " })),
      normalizeUpstreamError(400, json, JSON.stringify({ code: 400, msg: 123 })),
      normalizeUpstreamError(400, json, JSON.stringify([1, 2])),
      normalizeUpstreamError(400, json, JSON.stringify(null)),
      normalizeUpstreamError(400, json, "not json"),
      normalizeUpstreamError(400, "", JSON.stringify({ code: 400, msg: "x" })),
      normalizeUpstreamError(500, "text/html", "<html>bad gateway</html>"),
    ]
    for (const value of untouched) expect(value).toBeNull()
  })
})
