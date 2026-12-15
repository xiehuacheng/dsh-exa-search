/**
 * Exa MCP search provider for the DeepSeek Harness web seam.
 *
 * Exa publishes an official MCP server at `https://mcp.exa.ai/mcp` that answers
 * `tools/call` for `web_search_exa` without requiring an API key. That makes it
 * the cheapest way to give this harness real web search: no vendor account, no
 * credential, no auxiliary model turn.
 *
 * The seam expects `sources[]` with URLs, but Exa answers with a single text
 * block formatted as repeated `Title:` / `URL:` / `Published:` / `Highlights:`
 * records. This provider parses those records rather than scraping model prose,
 * and throws when the block contains no URL, so a silently degraded response
 * cannot masquerade as an empty result set.
 *
 * Transport is MCP JSON-RPC over HTTP; the endpoint may answer either with a
 * plain JSON body or with an SSE frame, so both are decoded.
 *
 * @module @orange/dsh-exa-search
 */
import z from '@deepseek-ai/schemastery'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { WebError } from '@deepseek-ai/dsh-web'

/** Stable id this provider registers under. */
export const EXA_PROVIDER_ID = 'exa-mcp'
/** Official Exa MCP endpoint. */
export const EXA_DEFAULT_ENDPOINT = 'https://mcp.exa.ai/mcp'
/** Tool that performs a search. */
export const EXA_DEFAULT_TOOL = 'web_search_exa'
/** Results requested when the caller names no bound. */
export const EXA_DEFAULT_NUM_RESULTS = 8
/** Request budget for one search. */
export const EXA_DEFAULT_TIMEOUT_MS = 30_000
/** Extra attempts after a transient transport or 5xx/429 failure. */
export const EXA_DEFAULT_MAX_RETRIES = 2

/** Cordis plugin name used by loader diagnostics. */
export const name = 'web-search-exa'
/** The web seam this provider registers into. */
export const inject = ['web']

export const Config = z.object({
  endpoint: z.string().default(EXA_DEFAULT_ENDPOINT).volatile(),
  toolName: z.string().default(EXA_DEFAULT_TOOL).volatile(),
  defaultNumResults: z.number().step(1).min(1).default(EXA_DEFAULT_NUM_RESULTS).volatile(),
  timeoutMs: z.number().step(1).min(1000).default(EXA_DEFAULT_TIMEOUT_MS).volatile(),
  maxRetries: z.number().step(1).min(0).max(5).default(EXA_DEFAULT_MAX_RETRIES).volatile(),
  /** Literal Exa API key; prefer `apiKeyEnv` so no secret enters configuration. */
  apiKey: z.string().role('secret').volatile(),
  /**
   * Credential reference for an Exa API key. With one, searches bill to your Exa
   * account (10 QPS, $10/month of credits) instead of the shared anonymous tier
   * (2 QPS, 50 requests/day). Without one, the provider stays anonymous.
   */
  apiKeyEnv: z.string().role('credential-ref').default('EXA_API_KEY').volatile(),
})

/**
 * Read one config field, tolerating both shapes `apply` can receive: the
 * Loader's live config (each field a readable accessor) and a plain resolved
 * object.
 * @param field - the config field, an accessor, or undefined.
 * @param fallback - value to use when the field is absent or nullish.
 * @returns the field's current value.
 */
function readField(field, fallback) {
  if (field === undefined || field === null) return fallback
  const value = typeof field.get === 'function' ? field.get() : field
  return value === undefined || value === null ? fallback : value
}

/** Throw the provider's stable cancellation error when the caller already aborted. */
function throwIfAborted(signal) {
  if (signal?.aborted === true) throw aborted(signal)
}

/**
 * Wait before a retry, abandoning the wait when the caller cancels.
 * @param ms - backoff delay.
 * @param signal - the caller's cancellation signal.
 */
async function sleep(ms, signal) {
  await new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms)
    if (signal === undefined) return
    const onAbort = () => {
      clearTimeout(timer)
      reject(aborted(signal))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Resolve the Exa API key, if the deployment configured one. A missing key is
 * normal: the endpoint answers anonymously. A resolver that throws is treated as
 * absent rather than fatal, so a stale credential reference cannot take search
 * down when the anonymous tier would have worked.
 * @param options - one search's fully defaulted options.
 * @param signal - abort signal for the surrounding search.
 * @returns the key, or undefined for anonymous access.
 */
async function resolveApiKey(options, signal) {
  if (typeof options.apiKey === 'string' && options.apiKey.length > 0) return options.apiKey
  if (options.apiKeyEnv === undefined || options.apiKeyEnv === null) return undefined
  let reference
  try {
    reference = credentialRef(options.apiKeyEnv)
  } catch {
    // A name outside the reference grammar addresses nothing; stay anonymous.
    return undefined
  }
  throwIfAborted(signal)
  const credentials = options.ctx?.get?.('credentials')
  if (credentials !== undefined) {
    try {
      const resolved = await credentials.resolve(reference)
      if (typeof resolved?.value === 'string' && resolved.value.length > 0) return resolved.value
    } catch (error) {
      if (signal?.aborted === true) throw aborted(signal, error)
      // An unreadable store is not a reason to refuse an anonymous search.
    }
  }
  const ambient = process.env[reference]
  if (typeof ambient === 'string' && ambient.length > 0) return ambient
  return undefined
}

/** Build the provider's stable cancellation error while retaining the caller's reason. */
function aborted(signal, fallback) {
  return new WebError('Exa search aborted', 'WEB_ABORTED', {
    cause: signal?.aborted === true ? signal.reason : fallback,
  })
}

/** True for a fetch or `AbortSignal` abort, surfaced as `WEB_ABORTED`. */
function isAbortError(error) {
  return error instanceof DOMException && error.name === 'AbortError'
}

/**
 * Decode an MCP response body, which is either a JSON document or an SSE
 * stream whose `data:` frames each carry one JSON message.
 * @param text - the raw response body.
 * @returns the JSON-RPC message, preferring one that carries `result` or `error`.
 */
export function decodeMcpBody(text) {
  const trimmed = text.trim()
  const candidates = []
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    candidates.push(trimmed)
  } else {
    for (const line of trimmed.split(/\r?\n/u)) {
      const match = /^data:\s*(.*)$/u.exec(line)
      if (match !== null && match[1].trim().length > 0) candidates.push(match[1])
    }
  }
  let fallback
  for (const candidate of candidates) {
    let parsed
    try {
      parsed = JSON.parse(candidate)
    } catch {
      continue
    }
    if (parsed !== null && typeof parsed === 'object' && ('result' in parsed || 'error' in parsed)) {
      return parsed
    }
    fallback ??= parsed
  }
  if (fallback !== undefined) return fallback
  throw new WebError(`Exa MCP returned a body that is not JSON or SSE: ${trimmed.slice(0, 200)}`, 'WEB_PROVIDER_ERROR')
}

/**
 * Split Exa's packed search text into its source records.
 *
 * Each record begins with a `Title:` line, so records are delimited by those
 * positions rather than by the `---` separators, which can also appear inside
 * highlighted page content.
 * @param text - the text block Exa returned.
 * @returns one entry per record, in the order Exa produced them.
 */
export function parseExaRecords(text) {
  if (typeof text !== 'string' || text.length === 0) return []
  const starts = []
  const titlePattern = /^Title:\s*(.*)$/gmu
  for (let match = titlePattern.exec(text); match !== null; match = titlePattern.exec(text)) {
    starts.push({ index: match.index, title: match[1].trim() })
  }
  if (starts.length === 0) return []

  const records = []
  for (const [position, start] of starts.entries()) {
    const end = position + 1 < starts.length ? starts[position + 1].index : text.length
    const chunk = text.slice(start.index, end)

    const urlMatch = /^URL:\s*(\S+)\s*$/mu.exec(chunk)
    if (urlMatch === null) continue
    const url = urlMatch[1]
    if (!URL.canParse(url)) continue

    const record = { url }
    if (start.title.length > 0) record.title = start.title

    const publishedMatch = /^Published:\s*(\S+)\s*$/mu.exec(chunk)
    if (publishedMatch !== null && publishedMatch[1] !== 'N/A' && publishedMatch[1].length > 0) {
      record.publishedAt = publishedMatch[1]
    }

    const highlightsMatch = /^Highlights:\s*$/mu.exec(chunk)
    if (highlightsMatch !== null) {
      const body = chunk
        .slice(highlightsMatch.index + highlightsMatch[0].length)
        .replace(/^\s*\n/u, '')
        .trim()
        .replace(/\n*\s*---\s*$/u, '')
        .trim()
      if (body.length > 0) record.summary = body
    }
    records.push(record)
  }
  return records
}

/**
 * Project one MCP `tools/call` result into the seam's search result.
 * @param message - the decoded JSON-RPC message.
 * @param endpoint - the endpoint, for diagnostics.
 * @returns the normalized result.
 * @throws {@link WebError} `WEB_PROVIDER_ERROR` when the call failed or carried
 * no parseable source.
 */
export function mapMcpResult(message, endpoint) {
  if (message?.error !== undefined && message.error !== null) {
    const detail = message.error.message ?? JSON.stringify(message.error)
    // Exa's anonymous tier rate-limits by IP with a JSON-RPC error, not an HTTP
    // status: -32000 carries the quota rejection. Naming it here keeps a
    // throttled search from reading as a generic provider fault.
    if (message.error.code === -32000 || /rate.?limit|quota|too many/iu.test(String(detail))) {
      throw new WebError(
        `Exa MCP rate limit reached at ${endpoint}: ${String(detail)}. The anonymous tier allows 2 queries/second and 50 requests/day per IP; add an Exa API key (?exaApiKey=… or an Authorization header) to lift it.`,
        'WEB_PROVIDER_ERROR',
      )
    }
    throw new WebError(`Exa MCP call failed at ${endpoint}: ${String(detail)}`, 'WEB_PROVIDER_ERROR')
  }
  const result = message?.result
  const blocks = Array.isArray(result?.content) ? result.content : []
  const text = blocks
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')

  if (result?.isError === true) {
    throw new WebError(`Exa MCP reported an error at ${endpoint}: ${text.slice(0, 300)}`, 'WEB_PROVIDER_ERROR')
  }

  const sources = parseExaRecords(text)
  if (sources.length === 0) {
    throw new WebError(
      `Exa MCP returned no parseable search record from ${endpoint}; the response carried ${text.length} characters of text but no "Title:"/"URL:" pair`,
      'WEB_PROVIDER_ERROR',
    )
  }
  return { sources, truncated: false }
}

/** One search backend bound to `ctx.web`. */
export class ExaSearchProvider {
  /**
   * @param snapshot - reads the currently authoritative options for one search.
   */
  constructor(snapshot) {
    this.snapshot = snapshot
  }

  get id() {
    return EXA_PROVIDER_ID
  }

  get title() {
    return 'Exa (MCP)'
  }

  get description() {
    return {
      en: 'Exa’s public MCP search: real web results, no API key. Best-quality general search; shared anonymous service, so heavy use may be rate limited.',
      zh: 'Exa 公开 MCP 搜索：返回真实网页结果，无需 API key。通用搜索质量好；属共享匿名服务，高频使用可能被限速。',
    }
  }

  /** Cheap structural check; never touches the network. */
  available() {
    const options = this.snapshot()
    return URL.canParse(options.endpoint)
      && typeof options.toolName === 'string' && options.toolName.length > 0
      && Number.isInteger(options.defaultNumResults) && options.defaultNumResults > 0
  }

  /**
   * Run one search through Exa's MCP endpoint.
   * @param request - the query and optional result limit.
   * @param signal - optional cancellation signal.
   * @returns the normalized result.
   */
  async search(request, signal) {
    const options = this.snapshot()
    throwIfAborted(signal)

    // Absent key is a supported state, not an error: the anonymous tier answers
    // without one, just at 2 QPS and 50 requests/day.
    const apiKey = await resolveApiKey(options, signal)
    throwIfAborted(signal)

    const wanted = Number.isInteger(request?.maxResults) && request.maxResults > 0
      ? request.maxResults
      : options.defaultNumResults

    const body = {
      jsonrpc: '2.0',
      id: `dsh-exa-${Date.now()}`,
      method: 'tools/call',
      params: {
        name: options.toolName,
        arguments: { query: request.query, numResults: wanted },
      },
    }

    // Exa's anonymous endpoint occasionally resets a fresh TLS connection
    // (ECONNRESET) before the request lands — measured as an isolated failure
    // followed by immediate success. A short retry turns that into a recovery
    // instead of a user-visible "search failed", so transient transport faults
    // and 5xx/429 are retried while client errors are reported at once.
    //
    // A snapshot that omits maxRetries (older config, a hand-built context) must
    // still make one attempt, so the count is normalized here rather than trusted.
    const maxRetries = Number.isInteger(options.maxRetries) && options.maxRetries >= 0
      ? options.maxRetries
      : EXA_DEFAULT_MAX_RETRIES
    let response
    let lastError
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      throwIfAborted(signal)
      if (attempt > 0) {
        await sleep(250 * 3 ** (attempt - 1), signal)
      }
      const timeout = AbortSignal.timeout(options.timeoutMs)
      const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
      try {
        response = await fetch(options.endpoint, {
          method: 'POST',
          redirect: 'error',
          headers: {
            'content-type': 'application/json',
            'accept': 'application/json, text/event-stream',
            // An Exa key moves the request off the shared anonymous tier and
            // bills it to the account. Sent as a header rather than a query
            // parameter so it stays out of URLs and request logs.
            ...apiKey === undefined ? {} : { 'x-api-key': apiKey },
          },
          body: JSON.stringify(body),
          signal: combined,
        })
      } catch (error) {
        if (signal?.aborted === true || isAbortError(error)) throw aborted(signal, error)
        if (timeout.aborted) {
          lastError = new WebError(`Exa search timed out after ${options.timeoutMs}ms at ${options.endpoint}`, 'WEB_PROVIDER_ERROR')
          continue
        }
        lastError = new WebError(`Exa search request to ${options.endpoint} failed: ${String(error)}`, 'WEB_PROVIDER_ERROR', { cause: error })
        continue
      }

      if (response.ok) break
      if (response.status !== 429 && response.status < 500) break

      let detail = ''
      try {
        detail = (await response.text()).slice(0, 300)
      } catch {
        // A body that cannot be read contributes no detail.
      }
      const hint = response.status === 429 ? ' — the shared anonymous quota is exhausted; retry later.' : ''
      lastError = new WebError(
        `Exa MCP error (HTTP ${response.status}) from ${options.endpoint}${hint}${detail.length > 0 ? `: ${detail}` : ''}`,
        'WEB_PROVIDER_ERROR',
      )
      response = undefined
    }

    if (response === undefined) {
      throw lastError ?? new WebError(`Exa search failed at ${options.endpoint}`, 'WEB_PROVIDER_ERROR')
    }

    if (!response.ok) {
      let detail = ''
      try {
        detail = (await response.text()).slice(0, 300)
      } catch {
        // A body that cannot be read contributes no detail.
      }
      const hint = response.status === 429 ? ' — the shared anonymous quota is exhausted; retry later.' : ''
      throw new WebError(`Exa MCP error (HTTP ${response.status}) from ${options.endpoint}${hint}${detail.length > 0 ? `: ${detail}` : ''}`, 'WEB_PROVIDER_ERROR')
    }

    let text
    try {
      text = await response.text()
    } catch (error) {
      if (signal?.aborted === true || isAbortError(error)) throw aborted(signal, error)
      throw new WebError(`Exa MCP response body could not be read from ${options.endpoint}`, 'WEB_PROVIDER_ERROR', { cause: error })
    }

    return mapMcpResult(decodeMcpBody(text), options.endpoint)
  }
}

/**
 * Register the Exa search provider with `ctx.web`. The disposer is owned by the
 * calling fiber, so disabling the row unregisters it.
 * @param ctx - plugin context supplying the web service.
 * @param config - the row's resolved configuration.
 */
export function apply(ctx, config) {
  const snapshot = () => ({
    ctx,
    endpoint: readField(config?.endpoint, EXA_DEFAULT_ENDPOINT),
    toolName: readField(config?.toolName, EXA_DEFAULT_TOOL),
    defaultNumResults: readField(config?.defaultNumResults, EXA_DEFAULT_NUM_RESULTS),
    timeoutMs: readField(config?.timeoutMs, EXA_DEFAULT_TIMEOUT_MS),
    maxRetries: readField(config?.maxRetries, EXA_DEFAULT_MAX_RETRIES),
    apiKey: readField(config?.apiKey),
    apiKeyEnv: readField(config?.apiKeyEnv, 'EXA_API_KEY'),
  })
  ctx.web.registerSearchProvider(new ExaSearchProvider(snapshot))
}
