const JSON_MEDIA_TYPE = /^application\/(?:[a-z0-9.+-]+\+)?json$/i

/** Exact media-type comparison: `application/jsonp` must not pass for JSON. */
export function isJsonContentType(value: string | null): boolean {
  if (!value) return false
  const mediaType = value.split(";", 1)[0].trim()
  return JSON_MEDIA_TYPE.test(mediaType)
}

/**
 * OpenCode (through the AI SDK) only surfaces `error.message` from an OpenAI-shaped
 * error body; anything else degrades to the HTTP status phrase ("Too Many Requests").
 * Map the status the same way the SDK classifies it so clients keep their retry policy.
 */
function errorTypeForStatus(status: number): string {
  if (status === 401 || status === 403) return "authentication_error"
  if (status === 402) return "insufficient_quota"
  if (status === 429) return "rate_limit_exceeded"
  if (status >= 500) return "api_error"
  return "invalid_request_error"
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value !== "object" || value === null || Array.isArray(value) ? false : true
}

/**
 * CodeBuddy reports an exhausted account balance with code 14018 and a
 * "额度已用尽" message. It is NOT a per-model frequency limit — recording it
 * as one would show a false "model limited" notice. Both the raw upstream
 * `{code,msg}` envelope and an already OpenAI-shaped `{error:{...}}` body are
 * recognised. The numeric code is the authoritative signal; the message text
 * is a fallback because it is the only signal present in some responses.
 */
export function isQuotaExhausted(body: string): boolean {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return false
  }
  if (!isRecord(parsed)) return false

  // Walk the known envelope shapes: raw `{code,msg}`, the user's observed
  // `{error:{data:{code,msg}}}`, and OpenAI-shaped `{error:{code,message}}`.
  const errorObj = isRecord(parsed.error) ? parsed.error : null
  const dataObj = errorObj && isRecord(errorObj.data) ? errorObj.data : null
  const code = parsed.code ?? dataObj?.code ?? errorObj?.code
  if (code === 14018 || code === "14018") return true

  const msg = parsed.msg ?? dataObj?.msg ?? errorObj?.message
  return typeof msg === "string" && msg.includes("额度已用尽")
}

/**
 * Rewrite CodeBuddy's `{ code, msg }` envelope into the OpenAI error shape so the
 * upstream reason reaches the client instead of being replaced by the status text.
 *
 * Returns `null` when the body must be passed through verbatim: non-JSON content,
 * unparseable text, an already OpenAI-shaped error, or a missing/blank `msg`.
 * The status never decides *whether* to rewrite; it only picks `error.type`.
 * Callers must keep it as-is.
 */
export function normalizeUpstreamError(status: number, contentType: string | null, body: string): string | null {
  if (!isJsonContentType(contentType)) return null

  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return null
  }
  if (!isRecord(parsed)) return null

  const existing = parsed.error
  if (isRecord(existing) && typeof existing.message === "string") return null

  const rawMessage = parsed.msg
  if (typeof rawMessage !== "string") return null
  if (rawMessage.trim() === "") return null

  // Keep the upstream code and request id: they are what upstream support asks for,
  // and the SDK ignores unknown keys so they cost nothing on the client side.
  // OpenAI defines `code` as a string, so a numeric upstream code is stringified.
  const error: Record<string, unknown> = { message: rawMessage, type: errorTypeForStatus(status) }
  if (typeof parsed.code === "number" || typeof parsed.code === "string") error.code = String(parsed.code)
  if (typeof parsed.requestId === "string") error.request_id = parsed.requestId

  return JSON.stringify({ error })
}
