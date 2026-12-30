import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { Site } from "../shared"
import type { RateLimitStore } from "./rate-limit-store"
import { apiHeaders, channelHeaders } from "./headers"
import { SITE_ENDPOINTS } from "./login"
import type { ModelsListResponse } from "./models-endpoint"
import { isJsonContentType, isQuotaExhausted, normalizeUpstreamError } from "./openai-error"
import { withRetry } from "./retry"
import { anySignal, cancellableTimeoutSignal } from "./signal"
import { collectSse, collectSseFromStream, toChatCompletion } from "./stream-collect"
import type { TokenStore } from "./token-store"

/**
 * Base fields of `GET /health`. Cross-task contract: a probe parses
 * `status === "ok" && service === "codebuddy-quota"`, so both the keys and the
 * spelling are part of the API. The live body adds a process nonce (below) so a
 * probe can tell its own gateway from another OpenCode instance on the port.
 */
export const HEALTH_BODY = '{"status":"ok","service":"codebuddy-quota"}'

/** Connection-phase cap for proxy retries; cleared once response headers arrive. */
const UPSTREAM_CONNECT_TIMEOUT_MS = 15_000

const NONCE_KEY = Symbol.for("codebuddy-quota.gateway.nonce")

/** Process-wide nonce, stable across plugin module reloads via globalThis. */
export function processNonce(): string {
  const g = globalThis as unknown as Record<PropertyKey, string | undefined>
  if (!g[NONCE_KEY]) g[NONCE_KEY] = crypto.randomUUID()
  return g[NONCE_KEY] as string
}

/** Live health body: base fields plus the process nonce. */
export function healthBody(): string {
  return JSON.stringify({
    status: "ok",
    service: "codebuddy-quota",
    nonce: processNonce(),
  })
}

export function routeSite(url: string): Site | null {
  if (url.startsWith("/cn/v2/")) return "cn"
  if (url.startsWith("/intl/v2/")) return "intl"
  return null
}

export function upstreamUrl(
  site: Site,
  pathAfterV2: string,
  endpoint: string = SITE_ENDPOINTS[site],
): string {
  return `${endpoint}/v2/${pathAfterV2}`
}

/**
 * The path after `/v2/` with any query string stripped.
 *
 * Every route decision in `handleRequest` (embeddings, models, Accept
 * injection, aggregation) must key off this one helper: keying some branches off
 * the raw `req.url` made `?foo=1` silently skip aggregation, and a `startsWith`
 * test accepted nonsense like `chat/completionsXYZ`.
 */
export function pathOf(url: string): string {
  const after = url.split("/v2/")[1] ?? ""
  const query = after.indexOf("?")
  return query === -1 ? after : after.slice(0, query)
}

/** Local, quota-free routes; each is matched exactly, never by prefix. */
const EMBEDDINGS_PATH = "embeddings"
const MODELS_PATH = "models"
const CHAT_PATH = "chat/completions"

/** The bits of an HTTP request the handler needs. */
export interface ProxyRequest {
  url: string
  method?: string
  headers?: Record<string, string | string[] | undefined>
}

/** The bits of an HTTP response the handler writes to. */
export interface ProxyResponse {
  status(code: number): void
  setHeader(name: string, value: string): void
  write(chunk: string | Uint8Array): void
  end(chunk?: string | Uint8Array): void
}

/**
 * Pull a human-readable upstream message from a 429 body. `normalized` is the
 * rewritten OpenAI error (null when the body was already OpenAI-shaped or bad);
 * fall back through the raw text so the notice always carries a string.
 */
function extractErrorMessage(normalized: string | null, text: string): string {
  if (normalized) {
    try {
      const m = (JSON.parse(normalized) as { error?: { message?: unknown } }).error?.message
      if (typeof m === "string" && m !== "") return m
    } catch { /* fall through */ }
  }
  try {
    const parsed = JSON.parse(text) as { error?: { message?: unknown }; msg?: unknown }
    if (typeof parsed?.error?.message === "string" && parsed.error.message !== "") return parsed.error.message
    if (typeof parsed?.msg === "string" && parsed.msg !== "") return parsed.msg
  } catch { /* fall through */ }
  return text || "HTTP 429"
}

export interface HandleRequestDeps {
  store: TokenStore
  fetchImpl?: typeof fetch
  /** Reads the inbound body; injectable so the handler is testable without a socket. */
  readBody?: (req: ProxyRequest) => Promise<string>
  /** Aborts when the client disconnects, so we stop the upstream SSE stream. */
  signal?: AbortSignal
  /** Optional logger; errors are logged here, never echoed to the client body. */
  log?: (message: string) => void
  /** Local source for GET /v2/models; unwired in tests that don't exercise it. */
  models?: (site: Site) => Promise<ModelsListResponse>
  /** Optional best-effort recorder of model-level 429 limits. */
  rateLimitStore?: RateLimitStore
  /** Injectable for tests; defaults to real timers. */
  sleep?: (ms: number) => Promise<void>
  /** Injectable connection timeout for tests; defaults to 15s. Zero disables it. */
  connectTimeoutMs?: number
}

/** Emit OpenAI's error envelope, not a stack trace or a gateway-specific body. */
function sendModelsError(res: ProxyResponse, status: number, type: string, code: string, message: string): void {
  res.setHeader("Content-Type", "application/json")
  res.status(status)
  res.end(JSON.stringify({ error: { message, type, code } }))
}

/** Official identity the intl gateway requires as the first system message. */
const SYSTEM_PROMPT = "You are CodeBuddy Code."

/** Extract plain text from a message content (string or multimodal text parts). */
function identityText(content: unknown): string | null {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .filter((part) => part && typeof part === "object" && (part as { type?: unknown }).type === "text")
      .map((part) => String((part as { text?: unknown }).text ?? ""))
      .join("\n")
  }
  return null
}

/**
 * Force `stream:true`, and for intl prepend the official system prompt the
 * gateway's channel verification checks for. A caller-supplied leading system
 * message is kept as-is; only the identity prompt is prepended when missing.
 */
function prepareBody(body: string, site: Site, pathAfterV2: string): string {
  // /embeddings has no stream concept; injecting it makes the gateway answer
  // 10001 "Unmarshal embedding params failed".
  if (pathAfterV2 === EMBEDDINGS_PATH) return body
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>
    parsed.stream = true
    if (site === "intl" && Array.isArray(parsed.messages) && parsed.messages.length > 0) {
      const messages = parsed.messages as Array<{ role?: unknown; content?: unknown }>
      // The gate requires the identity specifically as a *system* message; a
      // developer-role copy does not satisfy it (verified against the gateway).
      // Normalise content (string or multimodal text parts) and compare exactly:
      // a loose substring would mistake an unrelated message mentioning the
      // name for the identity, while a bare `===` would miss trailing whitespace
      // and inject a duplicate. The identity may sit at any position — only
      // duplicates are avoided (verified against the gateway).
      const hasIdentity = messages.some(
        (m) => m?.role === "system" && identityText(m?.content)?.trim() === SYSTEM_PROMPT,
      )
      if (!hasIdentity) parsed.messages = [{ role: "system", content: SYSTEM_PROMPT }, ...messages]
    }
    return JSON.stringify(parsed)
  } catch {
    return body
  }
}

const copyHeaders = (from: Headers, to: ProxyResponse): void => {
  for (const [key, value] of from.entries()) {
    // Hop-by-hop / framing / content-encoding headers are unsafe to forward:
    // undici already decompressed the body, so a forwarded gzip header would
    // make strict clients try to gunzip plain text.
    if (
      key === "content-length" ||
      key === "transfer-encoding" ||
      key === "connection" ||
      key === "content-encoding" ||
      key === "keep-alive" ||
      key === "upgrade" ||
      key === "trailer"
    ) continue
    to.setHeader(key, value)
  }
}

export async function handleRequest(
  req: ProxyRequest,
  res: ProxyResponse,
  deps: HandleRequestDeps,
): Promise<void> {
  // Identify this listener before routing, auth, or the body read: the probe
  // must be answered even with no account configured. Exact match only — a
  // lookalike path must keep its existing 404 behaviour.
  if ((req.method === "GET" || req.method === undefined) && req.url === "/health") {
    res.setHeader("Content-Type", "application/json")
    res.status(200)
    res.end(healthBody())
    return
  }

  const site = routeSite(req.url ?? "")
  if (!site) {
    res.status(404)
    res.end("not found")
    return
  }

  // The cloud has no /v2/models route; serve the list locally so OpenAI clients
  // can discover exactly the models the provider actually imported. This must
  // return before any upstream fetch.
  const pathAfterV2 = pathOf(req.url ?? "")
  if (req.method === "GET" && pathAfterV2 === MODELS_PATH) {
    if (!deps.models) {
      sendModelsError(res, 501, "not_implemented", "not_implemented", "models endpoint is not available")
      return
    }
    // No account means there is no catalog to build the list from.
    if (!deps.store.get(site)) {
      sendModelsError(res, 503, "service_unavailable", "no_account", `no account for ${site}`)
      return
    }
    let list: ModelsListResponse
    try {
      list = await deps.models(site)
    } catch (error) {
      deps.log?.(`models endpoint error: ${String((error as Error)?.message ?? error)}`)
      sendModelsError(res, 502, "bad_gateway", "catalog_failed", "failed to load the model catalog")
      return
    }
    res.setHeader("Content-Type", "application/json")
    res.status(200)
    res.end(JSON.stringify(list))
    return
  }

  const readBody = deps.readBody ?? (() => Promise.resolve(""))
  // Read once: `readBody` is an injectable seam and need not be replayable.
  const raw = await readBody(req)
  // The model id identifies the rate-limit bucket; absent on non-chat/malformed bodies.
  let chatModel: string | undefined
  try {
    const parsed = JSON.parse(raw) as { model?: unknown }
    if (typeof parsed?.model === "string" && parsed.model !== "") chatModel = parsed.model
  } catch { /* not a JSON chat body */ }
  // Every /v2/embeddings call is forwarded to the cloud upstream, just like a
  // chat call, so it needs an account. `ensureFresh` rejects when none exists;
  // left uncaught that became an opaque empty 500 from `createProxy`'s
  // last-resort catch. Emit the models branch's envelope instead.
  if (!deps.store.get(site)) {
    sendModelsError(res, 503, "service_unavailable", "no_account", `no account for ${site}`)
    return
  }
  const auth = await deps.store.ensureFresh(site)
  // Use auth.endpoint so the request URL and apiHeaders' x-domain never diverge
  // (a mismatched x-domain is rejected upstream with 12403).
  const url = upstreamUrl(site, pathAfterV2, auth.endpoint)
  // A plain OpenAI client omits `stream` (or sends false) and expects one JSON
  // object. Only an explicit `stream: false` triggers aggregation; a missing
  // field stays on the existing streaming path. A malformed body is streaming.
  let wantsStream = true
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null
    wantsStream = parsed?.stream !== false
  } catch {
    // Malformed bodies fall through to the original streaming behaviour.
  }
  const body = prepareBody(raw, site, pathAfterV2)
  const doFetch = deps.fetchImpl ?? fetch
  const isChat = pathAfterV2 === CHAT_PATH

  let upstream: Response
  try {
    // Retry only before any byte has been sent to the client: once headers are
    // flushed a second attempt would interleave outputs or double-bill a stream.
    // Cap only the connection phase — a successful response may stream for long.
    upstream = await withRetry(async () => {
      // Cap only the header-wait phase with a dedicated signal; once headers
      // arrive `detach()` clears the timer without aborting, so a long SSE
      // stream is governed solely by the client's signal. A non-positive
      // timeout disables the cap entirely — no timer, no race, ever fires.
      const timeoutMs = deps.connectTimeoutMs ?? UPSTREAM_CONNECT_TIMEOUT_MS
      const timeout = timeoutMs > 0 ? cancellableTimeoutSignal(timeoutMs) : null
      let onAbort = () => {}
      const aborted = timeout
        ? new Promise<never>((_, reject) => {
            onAbort = () => {
              const timeoutError = new Error("upstream connect timeout") as Error & { connectTimeout?: boolean }
              timeoutError.connectTimeout = true
              reject(timeoutError)
            }
            timeout.addEventListener("abort", onAbort, { once: true })
          })
        : null
      let response: Response | undefined
      let succeeded = false
      const headers: Record<string, string> = {
        ...(isChat ? apiHeaders(auth, { accept: "text/event-stream" }) : apiHeaders(auth)),
        // Only intl is channel-gated; keep CN's existing header set untouched.
        ...(site === "intl" ? channelHeaders() : {}),
        "Content-Type": "application/json",
      }
      // The fetch must observe BOTH the client's signal and the connect timeout:
      // on timeout the combined signal aborts, cancelling the hung fetch instead
      // of leaking the connection while a retry starts a second one.
      const inputs = deps.signal ? (timeout ? [deps.signal, timeout] : [deps.signal]) : timeout ? [timeout] : []
      const combined = anySignal(inputs)
      const fetchPromise = doFetch(url, { method: "POST", headers, body, signal: combined })
      // A race the fetch loses must never surface as an unhandled rejection,
      // and its diagnostic value should survive in the log.
      fetchPromise.catch((e) => {
        deps.log?.(`proxy fetch settled after race: ${String((e as Error)?.message ?? e)}`)
      })
      try {
        response = await Promise.race(
          aborted ? [fetchPromise, aborted] : [fetchPromise],
        )
        succeeded = true
      } finally {
        if (timeout) {
          if (succeeded) timeout.detach()
          else timeout.cancel()
          timeout.removeEventListener("abort", onAbort)
        }
        // The success path never aborts the combined signal, so its abort-time
        // cleanup would never run; dispose the client-signal listener here.
        combined.dispose()
      }
      if (response.status === 502 || response.status === 503 || response.status === 504) {
        void response.body?.cancel().catch(() => {})
        throw new Error(`upstream HTTP ${response.status}`)
      }
      return response
    }, { signal: deps.signal, sleep: deps.sleep })
  } catch (err) {
    deps.log?.(`proxy upstream error: ${String((err as Error)?.message ?? err)}`)
    res.status(502)
    res.end() // never echo internal error detail (host/path) to the caller
    return
  }

  // The client may have disconnected while headers were in flight; release the
  // body and do not hand an aborted response to the streaming/aggregate path.
  if (deps.signal?.aborted) {
    void upstream.body?.cancel().catch(() => {})
    res.end()
    return
  }

  // Plain OpenAI clients expect a single JSON object. Upstream errors are never
  // aggregated; a chat error that is a JSON envelope gets normalized below so
  // clients can read the real reason instead of the HTTP status phrase.
  // A successful chat request clears any prior limit for this (account, model) —
  // covers both the streaming and aggregate paths, and never runs for a 429.
  if (isChat && upstream.ok && chatModel) {
    try { deps.rateLimitStore?.clear(site, auth.id, chatModel) } catch { /* best-effort */ }
  }

  const isAggregate = !wantsStream && upstream.ok && isChat
  if (isAggregate) {
    // Aggregate through a reader rather than `text()`: a client that walks away
    // must not still pay for the whole completion. Abort ends the response so
    // `createProxy`'s catch sees a closed socket, not an unhandled rejection.
    // The client may have aborted while headers were in flight; bail out before
    // touching the body, otherwise `read()` would throw a stray AbortError.
    if (deps.signal?.aborted) {
      res.end()
      return
    }
    const body = upstream.body
    let text: string
    if (body) {
      text = await collectSseFromStream(body, {
        signal: deps.signal,
        onAbort: () => { res.end() },
      })
    } else {
      text = await upstream.text()
    }
    if (deps.signal?.aborted) return
    const result = toChatCompletion(collectSse(text))
    res.setHeader("Content-Type", "application/json")
    res.status(upstream.status)
    res.end(JSON.stringify(result))
    return
  }

  // An upstream 401/403 on a request we authenticated is actionable: the shared
  // gateway uses the first plugin instance's credential store (by design), so a
  // re-login in a later instance can leave this store holding a stale token.
  // Keep the response untouched; only emit a hint that maps the symptom to the
  // known trade-off so it is diagnosable instead of a silent failure.
  if ((upstream.status === 401 || upstream.status === 403) && !isAggregate) {
    deps.log?.(
      `upstream ${upstream.status}: the shared gateway may hold a stale credential from the first plugin instance; restart OpenCode or re-login to refresh it`,
    )
  }

  // 429 chat errors: record the model-level limit (best-effort) and rewrite the
  // body so the client sees the upstream reason. `text()` is read exactly once —
  // both the recorder and the response rewrite reuse it. An exhausted account
  // balance (code 14018 / "额度已用尽") is NOT a per-model frequency limit, so
  // skip recording it — only pass the error through unchanged.
  if (isChat && upstream.status === 429) {
    const text = await upstream.text()
    if (deps.signal?.aborted) return
    const ct = upstream.headers.get("content-type")
    const normalized = isJsonContentType(ct) ? normalizeUpstreamError(429, ct, text) : null
    if (chatModel && !isQuotaExhausted(text)) {
      try {
        deps.rateLimitStore?.record(site, auth.id, chatModel, {
          message: extractErrorMessage(normalized, text),
          retryAfter: upstream.headers.get("retry-after"),
          at: Date.now(),
        })
      } catch { /* rate-limit notice is best-effort */ }
    }
    copyHeaders(upstream.headers, res)
    if (normalized !== null) {
      res.setHeader("Content-Type", "application/json; charset=utf-8")
      res.status(429)
      res.end(normalized)
      return
    }
    res.status(429)
    res.end(text)
    return
  }

  // Side effect only for chat errors: the AI SDK derives `error.message` from an
  // OpenAI-shaped body and falls back to the status phrase otherwise, which hides
  // the upstream reason ("Too Many Requests"). Keep the status so the client's
  // classification and backoff stay unchanged; only the body is rewritten.
  if (isChat && !upstream.ok && isJsonContentType(upstream.headers.get("content-type"))) {
    const text = await upstream.text()
    if (deps.signal?.aborted) return
    const normalized = normalizeUpstreamError(upstream.status, upstream.headers.get("content-type"), text)
    // Copy first so retry-after and other hints survive, then override the type:
    // headers must be set before status(), which is where Node emits the head.
    copyHeaders(upstream.headers, res)
    if (normalized !== null) {
      res.setHeader("Content-Type", "application/json; charset=utf-8")
      res.status(upstream.status)
      res.end(normalized)
      return
    }
    res.status(upstream.status)
    res.end(text)
    return
  }

  copyHeaders(upstream.headers, res)
  res.status(upstream.status)

  const reader = upstream.body?.getReader()
  if (!reader) {
    const text = await upstream.text()
    res.end(text)
    return
  }
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    res.write(value)
  }
  res.end()
}

export interface ProxyServer {
  start(port: number): Promise<void>
  close(): Promise<void>
}

/**
 * Bind options for the listener. An injected object overrides the defaults
 * field by field. Only options Node/Bun actually recognize belong here.
 */
export interface ListenOptions {
  exclusive?: boolean
}

/**
 * Bind options for the fixed local port. `exclusive:false` is an explicit
 * `server.listen` option (disables SO_EXCLUSIVEADDRUSE on Windows). A genuinely
 * occupied/orphaned port is NOT recovered here — that is the EADDRINUSE probe's
 * job in gateway-owner.ts. There is no `reuseAddr` server.listen option (it is
 * silently ignored), so none is carried; `reusePort` must never be set because
 * under Bun it lets two processes share the port and split requests across
 * per-process token stores, causing intermittent 401s. A guard test pins this.
 */
export const DEFAULT_LISTEN_OPTIONS: Required<ListenOptions> = { exclusive: false }

export function createProxy(deps: {
  store: TokenStore
  fetchImpl?: typeof fetch
  log?: (message: string) => void
  models?: (site: Site) => Promise<ModelsListResponse>
  rateLimitStore?: RateLimitStore
  listenOptions?: ListenOptions
}): ProxyServer {
  const server = createServer((incoming: IncomingMessage, outgoing: ServerResponse) => {
    const headers: Record<string, string> = {}
    for (const [k, v] of Object.entries(incoming.headers)) {
      if (typeof v === "string") headers[k] = v
      else if (Array.isArray(v)) headers[k] = v.join(", ")
    }
    const controller = new AbortController()
    // A client that disconnects (Esc / tab close) must stop the upstream stream,
    // otherwise the full SSE answer is generated and billed to the user's quota.
    outgoing.on("close", () => controller.abort())
    incoming.on("aborted", () => controller.abort())
    const chunks: Buffer[] = []
    let size = 0
    const MAX_BODY = 8 * 1024 * 1024
    let tooLarge = false
    incoming.on("data", (c: Buffer) => {
      size += c.length
      if (size > MAX_BODY) {
        tooLarge = true
        controller.abort()
        return
      }
      chunks.push(c)
    })
    incoming.on("end", () => {
      if (tooLarge || controller.signal.aborted) {
        if (!outgoing.headersSent) outgoing.writeHead(413)
        outgoing.end()
        return
      }
      const text = Buffer.concat(chunks).toString("utf8")
      const response: ProxyResponse = {
        status: (code) => outgoing.writeHead(code),
        setHeader: (name, value) => outgoing.setHeader(name, value),
        write: (chunk) => { outgoing.write(chunk) },
        end: (chunk) => { outgoing.end(chunk) },
      }
      void handleRequest(
        { url: incoming.url ?? "", method: incoming.method, headers },
        response,
        {
          store: deps.store,
          fetchImpl: deps.fetchImpl,
          readBody: async () => text,
          signal: controller.signal,
          log: deps.log,
          models: deps.models,
          rateLimitStore: deps.rateLimitStore,
        },
      ).catch(() => {
        if (controller.signal.aborted) return
        if (!outgoing.headersSent) outgoing.writeHead(500)
        outgoing.end()
      })
    })
  })
  return {
    start: (port) =>
      new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => reject(error)
        server.once("error", onError)
        const options = { ...DEFAULT_LISTEN_OPTIONS, ...deps.listenOptions }
        server.listen({ port, host: "127.0.0.1", ...options }, () => {
          // The temporary bind-error listener must not linger after a successful
          // listen; otherwise it accumulates on repeated start attempts.
          server.removeListener("error", onError)
          resolve()
        })
      }),
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()))
      }),
  }
}
