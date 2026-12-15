// Guards the two things that break silently: the transport decode (Exa answers
// SSE or JSON) and the record parser (a response with no URL must fail loudly,
// never look like an empty result set).
//
// Run with: node test/search.test.mjs
import assert from 'node:assert/strict'
import {
  decodeMcpBody,
  ExaSearchProvider,
  EXA_PROVIDER_ID,
  mapMcpResult,
  parseExaRecords,
} from '../src/index.js'

let passed = 0
function check(label, fn) {
  fn()
  passed += 1
  console.log(`  ✓ ${label}`)
}

async function checkAsync(label, fn) {
  await fn()
  passed += 1
  console.log(`  ✓ ${label}`)
}

// A trimmed copy of a real web_search_exa payload captured from
// https://mcp.exa.ai/mcp.
const realText = `Title: Bun v1.4.5 | Bun Blog
URL: https://bun.com/blog/bun-v1.4.5
Published: 2026-11-19T07:10:25.000Z
Author: Dylan Conway
Highlights:
Bun v1.4.5 is a security release.

---

Title: bun - npm
URL: https://www.npmjs.com/package/bun
Published: N/A
Author: N/A
Highlights:
Package detail text.

---`

console.log('parseExaRecords')

check('splits records on Title: and extracts url/title/publishedAt/summary', () => {
  const records = parseExaRecords(realText)
  assert.equal(records.length, 2)
  assert.equal(records[0].url, 'https://bun.com/blog/bun-v1.4.5')
  assert.equal(records[0].title, 'Bun v1.4.5 | Bun Blog')
  assert.equal(records[0].publishedAt, '2026-11-19T07:10:25.000Z')
  assert.match(records[0].summary, /security release/u)
  assert.equal(records[1].url, 'https://www.npmjs.com/package/bun')
})

check('treats "N/A" published as absent', () => {
  const [, second] = parseExaRecords(realText)
  assert.equal(second.publishedAt, undefined)
})

check('does not split on a --- that appears inside highlights', () => {
  const text = `Title: A
URL: https://a.example/x
Highlights:
line one
---
line three`
  const records = parseExaRecords(text)
  assert.equal(records.length, 1, 'inner separator must not become a second record')
  assert.match(records[0].summary, /line three/u)
})

check('skips records without a valid URL', () => {
  const text = `Title: no url here
Highlights:
body

---

Title: good
URL: https://good.example/p`
  const records = parseExaRecords(text)
  assert.equal(records.length, 1)
  assert.equal(records[0].url, 'https://good.example/p')
})

check('returns nothing for empty or malformed text', () => {
  assert.deepEqual(parseExaRecords(''), [])
  assert.deepEqual(parseExaRecords('just prose with no records'), [])
  assert.deepEqual(parseExaRecords(undefined), [])
})

console.log('decodeMcpBody')

check('decodes a plain JSON body', () => {
  const message = decodeMcpBody('{"jsonrpc":"2.0","id":1,"result":{"content":[]}}')
  assert.deepEqual(message.result, { content: [] })
})

check('decodes an SSE frame', () => {
  const sse = 'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"isError":false}}\n\n'
  const message = decodeMcpBody(sse)
  assert.equal(message.result.isError, false)
})

check('throws on a body that is neither', () => {
  assert.throws(() => decodeMcpBody('<html>nope</html>'), /is not JSON or SSE/u)
})

console.log('mapMcpResult')

check('maps a successful call to sources', () => {
  const result = mapMcpResult({ result: { content: [{ type: 'text', text: realText }] } }, 'https://mcp.exa.ai/mcp')
  assert.equal(result.sources.length, 2)
  assert.equal(result.truncated, false)
})

check('throws on a JSON-RPC error', () => {
  assert.throws(
    () => mapMcpResult({ error: { message: 'bad request' } }, 'https://mcp.exa.ai/mcp'),
    /bad request/u,
  )
})

check('throws when the payload has no URL rather than returning empty', () => {
  assert.throws(
    () => mapMcpResult({ result: { content: [{ type: 'text', text: 'no results found' }] } }, 'https://mcp.exa.ai/mcp'),
    (error) => {
      assert.equal(error.code, 'WEB_PROVIDER_ERROR')
      assert.match(error.message, /no parseable search record/u)
      return true
    },
  )
})

check('names the -32000 quota rejection as a rate limit', () => {
  assert.throws(
    () => mapMcpResult({ error: { code: -32000, message: 'Rate limit exceeded' } }, 'https://mcp.exa.ai/mcp'),
    (error) => {
      assert.match(error.message, /rate limit reached/u)
      assert.match(error.message, /50 requests\/day/u)
      return true
    },
  )
})

check('throws when the tool reported isError', () => {
  assert.throws(
    () => mapMcpResult({ result: { isError: true, content: [{ type: 'text', text: 'quota exceeded' }] } }, 'https://mcp.exa.ai/mcp'),
    /quota exceeded/u,
  )
})

console.log('ExaSearchProvider')

await checkAsync('registers a stable id and a title, and reports availability offline', () => {
  const provider = new ExaSearchProvider(() => ({
    endpoint: 'https://mcp.exa.ai/mcp',
    toolName: 'web_search_exa',
    defaultNumResults: 8,
    timeoutMs: 30_000,
  }))
  assert.equal(provider.id, EXA_PROVIDER_ID)
  assert.equal(provider.title, 'Exa (MCP)')
  assert.equal(provider.available(), true)
})

check('is unavailable when the endpoint cannot be parsed', () => {
  const provider = new ExaSearchProvider(() => ({
    endpoint: 'not a url',
    toolName: 'web_search_exa',
    defaultNumResults: 8,
    timeoutMs: 30_000,
  }))
  assert.equal(provider.available(), false)
})

await checkAsync('sends an MCP tools/call and honours maxResults', async () => {
  const originalFetch = globalThis.fetch
  let captured
  globalThis.fetch = async (url, init) => {
    captured = { url, init, body: JSON.parse(init.body) }
    return new Response(`data: ${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: realText }] } })}\n\n`, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })
  }
  try {
    const provider = new ExaSearchProvider(() => ({
      endpoint: 'https://mcp.exa.ai/mcp',
      toolName: 'web_search_exa',
      defaultNumResults: 8,
      timeoutMs: 30_000,
    }))
    const result = await provider.search({ query: 'bun release', maxResults: 3 })
    assert.equal(captured.url, 'https://mcp.exa.ai/mcp')
    assert.equal(captured.body.method, 'tools/call')
    assert.equal(captured.body.params.name, 'web_search_exa')
    assert.equal(captured.body.params.arguments.query, 'bun release')
    assert.equal(captured.body.params.arguments.numResults, 3, 'maxResults must win over the default')
    assert.match(captured.init.headers.accept, /text\/event-stream/u)
    assert.equal(result.sources.length, 2)
  } finally {
    globalThis.fetch = originalFetch
  }
})

await checkAsync('falls back to defaultNumResults when the caller sets no bound', async () => {
  const originalFetch = globalThis.fetch
  let body
  globalThis.fetch = async (url, init) => {
    body = JSON.parse(init.body)
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: realText }] } }), { status: 200 })
  }
  try {
    const provider = new ExaSearchProvider(() => ({
      endpoint: 'https://mcp.exa.ai/mcp',
      toolName: 'web_search_exa',
      defaultNumResults: 8,
      timeoutMs: 30_000,
    }))
    await provider.search({ query: 'x' })
    assert.equal(body.params.arguments.numResults, 8)
  } finally {
    globalThis.fetch = originalFetch
  }
})

await checkAsync('surfaces HTTP 429 with quota guidance', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => new Response('slow down', { status: 429 })
  try {
    const provider = new ExaSearchProvider(() => ({
      endpoint: 'https://mcp.exa.ai/mcp',
      toolName: 'web_search_exa',
      defaultNumResults: 8,
      timeoutMs: 30_000,
    }))
    await assert.rejects(() => provider.search({ query: 'x' }), (error) => {
      assert.equal(error.code, 'WEB_PROVIDER_ERROR')
      assert.match(error.message, /429/u)
      assert.match(error.message, /anonymous quota/u)
      return true
    })
  } finally {
    globalThis.fetch = originalFetch
  }
})

const retrySnapshot = () => ({
  endpoint: 'https://mcp.exa.ai/mcp',
  toolName: 'web_search_exa',
  defaultNumResults: 8,
  timeoutMs: 30_000,
  maxRetries: 2,
})

const okBody = JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: realText }] } })

console.log('api key handling')

await checkAsync('sends x-api-key when the credential store resolves a key', async () => {
  const originalFetch = globalThis.fetch
  let headers
  globalThis.fetch = async (url, init) => {
    headers = init.headers
    return new Response(okBody, { status: 200 })
  }
  try {
    const provider = new ExaSearchProvider(() => ({
      ...retrySnapshot(),
      ctx: { get: () => ({ resolve: async () => ({ value: 'exa-test-key' }) }) },
      apiKeyEnv: 'EXA_API_KEY',
    }))
    await provider.search({ query: 'x' })
    assert.equal(headers['x-api-key'], 'exa-test-key')
  } finally {
    globalThis.fetch = originalFetch
  }
})

await checkAsync('stays anonymous when no key resolves', async () => {
  const originalFetch = globalThis.fetch
  let headers
  globalThis.fetch = async (url, init) => {
    headers = init.headers
    return new Response(okBody, { status: 200 })
  }
  try {
    const provider = new ExaSearchProvider(() => ({
      ...retrySnapshot(),
      ctx: { get: () => undefined },
      apiKeyEnv: 'EXA_API_KEY_UNSET_FOR_THIS_TEST',
    }))
    await provider.search({ query: 'x' })
    assert.equal(headers['x-api-key'], undefined, 'no key must mean no header, not an empty one')
  } finally {
    globalThis.fetch = originalFetch
  }
})

await checkAsync('falls back to anonymous when the credential lookup throws', async () => {
  const originalFetch = globalThis.fetch
  let headers
  globalThis.fetch = async (url, init) => {
    headers = init.headers
    return new Response(okBody, { status: 200 })
  }
  try {
    const provider = new ExaSearchProvider(() => ({
      ...retrySnapshot(),
      ctx: { get: () => ({ resolve: async () => { throw new Error('store unavailable') } }) },
      apiKeyEnv: 'EXA_API_KEY',
    }))
    const result = await provider.search({ query: 'x' })
    assert.equal(headers['x-api-key'], undefined)
    assert.equal(result.sources.length, 2, 'a broken store must not break searching')
  } finally {
    globalThis.fetch = originalFetch
  }
})

console.log('retry behaviour')

await checkAsync('recovers when a transient transport fault precedes success', async () => {
  const originalFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => {
    calls += 1
    if (calls === 1) throw new TypeError('fetch failed', { cause: Object.assign(new Error('socket reset'), { code: 'ECONNRESET' }) })
    return new Response(okBody, { status: 200 })
  }
  try {
    const result = await new ExaSearchProvider(retrySnapshot).search({ query: 'x' })
    assert.equal(calls, 2, 'the second attempt must actually run')
    assert.equal(result.sources.length, 2)
  } finally {
    globalThis.fetch = originalFetch
  }
})

await checkAsync('retries a 503 and then succeeds', async () => {
  const originalFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => {
    calls += 1
    if (calls === 1) return new Response('upstream down', { status: 503 })
    return new Response(okBody, { status: 200 })
  }
  try {
    const result = await new ExaSearchProvider(retrySnapshot).search({ query: 'x' })
    assert.equal(calls, 2)
    assert.equal(result.sources.length, 2)
  } finally {
    globalThis.fetch = originalFetch
  }
})

await checkAsync('does not retry a 400', async () => {
  const originalFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => {
    calls += 1
    return new Response('bad tool', { status: 400 })
  }
  try {
    await assert.rejects(() => new ExaSearchProvider(retrySnapshot).search({ query: 'x' }))
    assert.equal(calls, 1, 'client errors must fail fast')
  } finally {
    globalThis.fetch = originalFetch
  }
})

await checkAsync('gives up after maxRetries and reports the last failure', async () => {
  const originalFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => {
    calls += 1
    return new Response('still down', { status: 500 })
  }
  try {
    await assert.rejects(() => new ExaSearchProvider(retrySnapshot).search({ query: 'x' }), /500/u)
    assert.equal(calls, 3, 'one initial attempt plus two retries')
  } finally {
    globalThis.fetch = originalFetch
  }
})

await checkAsync('stops retrying when the caller aborts', async () => {
  const originalFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => {
    calls += 1
    return new Response('down', { status: 500 })
  }
  try {
    const controller = new AbortController()
    const pending = new ExaSearchProvider(retrySnapshot).search({ query: 'x' }, controller.signal)
    setTimeout(() => controller.abort(), 50)
    await assert.rejects(() => pending, (error) => {
      assert.equal(error.code, 'WEB_ABORTED')
      return true
    })
    assert.ok(calls < 3, 'abort must cut the retry loop short')
  } finally {
    globalThis.fetch = originalFetch
  }
})

console.log(`\n${passed} checks passed`)
