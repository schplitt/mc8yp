import type { Buffer } from 'node:buffer'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { encode } from '@toon-format/toon'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BLOCKED_REQUEST_PREFIX, createCumulocitySafeFetch, disposeSandbox, execute } from '../src/codemode/execute'
import { disposeAllSandboxSessions } from '../src/codemode/sandbox'
import type { Spec } from '../src/utils/capability-resolution'
import { bustCapabilityCache, setCachedCapabilities } from '../src/utils/capability-discovery'
import { c8yMcpServer } from '../src/server-instance'
import { parseAllowRule, parseRestrictionRule } from '../src/utils/restrictions'
import type { AllowRule, RestrictionRule } from '../src/utils/restrictions'
import * as client from '../src/utils/client'

const TEST_TENANT = 'https://tenant.example.com'

function parseSingleRule(input: string): RestrictionRule {
  const result = parseRestrictionRule([input])
  const rule = result.parsedRules[0]
  if (!rule || result.failedRules.length > 0) {
    throw new Error(`Expected a valid restriction rule: ${input}`)
  }
  return rule
}

function parseSingleAllowRule(input: string): AllowRule {
  const result = parseAllowRule([input])
  const rule = result.parsedRules[0]
  if (!rule || result.failedRules.length > 0) {
    throw new Error(`Expected a valid allow rule: ${input}`)
  }
  return rule
}

const INVALID_RESTRICTION_QUERY_PAYLOADS = [
  '/inventory/managedObjects");globalThis.pwned=true;("',
  // eslint-disable-next-line no-template-curly-in-string
  '/inventory/${globalThis.pwned=true}',
  '/inventory/managedObjects`);globalThis.pwned=true;//',
  '/inventory/*/..//*/**',
  '/inventory/managedObjects*/globalThis.pwned=true',
  '/inventory/managedObjects\u2028globalThis.pwned=true',
  '/inventory/managedObjects\u2029globalThis.pwned=true',
  'GET:/inventory/managedObjects");globalThis.pwned=true;("',
  // eslint-disable-next-line no-template-curly-in-string
  'POST:/inventory/${globalThis.pwned=true}',
  '/inventory/managedObjects?x=1',
  '/inventory/managedObjects#frag',
  'BAD:/inventory/managedObjects',
  '/inventory/**evil',
  'POST:/inventory/**evil',
  'GET:inventory/managedObjects',
] as const

function expectedRestrictedRequestMessage(method: string, path: string, matchingRules: readonly string[]): string {
  return [
    BLOCKED_REQUEST_PREFIX,
    '',
    'This operation is intentionally denied by the current MCP connection configuration.',
    'It did not fail at the Cumulocity API and it was not executed against the tenant.',
    'Retrying or trying the same operation again through this connection will not succeed.',
    '',
    'Report this to the user as a connection-level access restriction.',
    'If the operation is needed, the MCP restrictions for this connection must be updated by whoever manages that configuration.',
    '',
    'Blocked operation:',
    `Method: ${method}`,
    `Path: ${path}`,
    'Matching restrictions:',
    ...matchingRules.map((rule) => `- ${rule}`),
  ].join('\n')
}

// ─────────────────────────────────────────────────────────────────────────
// Test spec — a small core spec exercising derivation, discovery, docs,
// and policy filtering inside the real sandbox.
// ─────────────────────────────────────────────────────────────────────────

const TEST_CORE_SPEC = {
  info: { title: 'Cumulocity Core', description: 'Test core spec.' },
  tags: [
    { name: 'Alarms', description: 'Alarm domain documentation. Query grammar: severity eq MAJOR.' },
  ],
  paths: {
    '/alarm/alarms': {
      get: {
        operationId: 'getAlarmCollectionResource',
        summary: 'Retrieve all alarms',
        tags: ['Alarms'],
        parameters: [
          { name: 'pageSize', in: 'query', schema: { type: 'number' }, description: 'Page size' },
          { name: 'withTotalPages', in: 'query', schema: { type: 'boolean' } },
          { name: 'Authorization', in: 'header', schema: { type: 'string' } },
        ],
      },
      post: {
        operationId: 'postAlarmCollectionResource',
        summary: 'Create an alarm',
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object' } } } },
      },
    },
    '/inventory/managedObjects': {
      get: {
        operationId: 'getManagedObjectCollectionResource',
        summary: 'Retrieve all managed objects',
        parameters: [{ name: 'pageSize', in: 'query', schema: { type: 'number' } }],
      },
    },
    '/alarm/alarms/{id}': {
      get: {
        operationId: 'getAlarmResource',
        summary: 'Retrieve a specific alarm',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
      },
      delete: {
        operationId: 'deleteAlarmResource',
        summary: 'Delete an alarm',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
      },
    },
    '/secret': {
      get: { 'operationId': 'getSecret', 'summary': 'Excluded op', 'x-mc8yp-exclude': true },
    },
  },
} as unknown as Spec

// ─────────────────────────────────────────────────────────────────────────
// Shared harness: stub the MCP context so execute() picks up restrictions
// and stub resolveC8yAuth so it does not look in the keychain.
// ─────────────────────────────────────────────────────────────────────────

function stubExecuteCtx(opts: {
  restrictions?: readonly RestrictionRule[]
  allowRules?: readonly AllowRule[]
  env?: 'cli' | 'server'
  auth?: { tenantUrl: string, authorizationHeader: string } | undefined
  core?: Spec
  services?: Record<string, Spec>
  sessionId?: string
  enableSandbox?: boolean
} = {}): () => void {
  const ctxSpy = vi.spyOn(c8yMcpServer, 'ctx', 'get').mockReturnValue({
    sessionId: opts.sessionId,
    custom: {
      env: opts.env ?? 'cli',
      restrictions: opts.restrictions ?? [],
      allowRules: opts.allowRules ?? [],
      specs: { core: opts.core ?? ({ paths: {} } as unknown as Spec), specs: opts.services ?? {} },
      auth: opts.auth,
      enableSandbox: opts.enableSandbox,
    },
  } as unknown as ReturnType<typeof c8yMcpServer['ctx']['valueOf']>)
  return () => ctxSpy.mockRestore()
}

function mockAuth(tenantUrl: string, authorizationHeader = 'Bearer test'): void {
  vi.spyOn(client, 'resolveC8yAuth').mockResolvedValueOnce({ tenantUrl, authorizationHeader })
}

beforeEach(() => {
  setCachedCapabilities(TEST_TENANT, [])
})

afterEach(() => {
  vi.restoreAllMocks()
  bustCapabilityCache()
  // Drop all sandbox sessions so cross-call/isolation tests start clean.
  disposeAllSandboxSessions()
})

afterAll(async () => {
  // Tear down the lazy sandbox singleton so the Rust child process exits.
  await disposeSandbox()
})

// CLI-mode execute prepends a marker line followed by a blank line. The
// behavioural tests below strip it so they keep asserting on the actual
// function result; dedicated tests further down cover the marker explicitly
// so it cannot regress silently.
function stripCliTenantMarker(text: string): string {
  const match = /^(?:Executed against tenant: [^\n]+|No active tenant[^\n]+)\n\n/.exec(text)
  return match ? text.slice(match[0].length) : text
}

// ─────────────────────────────────────────────────────────────────────────
// Policy enforcement — two layers. Discovery filtering removes blocked
// operations from the namespace entirely (the method does not exist in the
// sandbox); the safeFetch middleware remains the security boundary for
// template-vs-concrete gaps, where a rule targets a concrete id that the
// templated method's visibility check cannot see.
// ─────────────────────────────────────────────────────────────────────────

describe('policy enforcement', () => {
  it('removes blocked operations from the namespace and from search', async () => {
    const restore = stubExecuteCtx({ core: TEST_CORE_SPEC, restrictions: [parseSingleRule('GET:/inventory/**')] })
    try {
      mockAuth(TEST_TENANT)
      const result = await execute(
        `async () => ({
          methodType: typeof c8y.getManagedObjectCollectionResource,
          targets: (await codemode.search('managed objects')).results.map((r) => r.target),
        })`,
      )
      const body = stripCliTenantMarker(result)
      expect(body).toContain('methodType: undefined')
      expect(body).not.toContain('getManagedObjectCollectionResource')
    } finally {
      restore()
    }
  })

  it('middleware blocks template-vs-concrete gaps before any HTTP call', async () => {
    // The rule targets a concrete id, so the templated method stays visible —
    // the middleware is the layer that must catch the actual call.
    const restore = stubExecuteCtx({ core: TEST_CORE_SPEC, restrictions: [parseSingleRule('GET:/alarm/alarms/123')] })
    try {
      mockAuth(TEST_TENANT)
      const result = await execute(`async () => await c8y.getAlarmResource({ id: '123' })`)
      expect(stripCliTenantMarker(result)).toBe(
        expectedRestrictedRequestMessage('GET', '/alarm/alarms/123', ['GET:/alarm/alarms/123']),
      )
    } finally {
      restore()
    }
  })

  it('lets restrictions take priority over matching allow rules in the middleware', async () => {
    const restore = stubExecuteCtx({
      core: TEST_CORE_SPEC,
      restrictions: [parseSingleRule('GET:/alarm/alarms/123')],
      allowRules: [parseSingleAllowRule('GET:/alarm/**')],
    })
    try {
      mockAuth(TEST_TENANT)
      const result = await execute(`async () => await c8y.getAlarmResource({ id: '123' })`)
      expect(stripCliTenantMarker(result)).toBe(
        expectedRestrictedRequestMessage('GET', '/alarm/alarms/123', ['GET:/alarm/alarms/123']),
      )
    } finally {
      restore()
    }
  })
})

// ─────────────────────────────────────────────────────────────────────────
// Success-path tests — run a local HTTP server and point the tenant URL at
// it so the full sandbox → host dispatch → safeFetch → undici → server
// roundtrip is exercised.
// ─────────────────────────────────────────────────────────────────────────

interface CapturedHttpRequest {
  method: string
  url: string
  headers: http.IncomingHttpHeaders
  body: string
}

interface TestServer {
  url: string
  requests: CapturedHttpRequest[]
  setResponse: (response: { status?: number, body?: unknown, contentType?: string }) => void
  close: () => Promise<void>
}

async function startTestServer(): Promise<TestServer> {
  const requests: CapturedHttpRequest[] = []
  let nextResponse = {
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ok: true }) as string,
  }

  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8')
    })
    req.on('end', () => {
      requests.push({
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body,
      })
      res.statusCode = nextResponse.status
      res.setHeader('content-type', nextResponse.contentType)
      res.end(nextResponse.body)
    })
  })

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve()
    })
  })
  const port = (server.address() as AddressInfo).port

  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    setResponse: (next) => {
      nextResponse = {
        status: next.status ?? 200,
        contentType: next.contentType ?? 'application/json',
        body: typeof next.body === 'string'
          ? next.body
          : next.body == null ? '' : JSON.stringify(next.body),
      }
    },
    close: () => new Promise<void>((resolve) => {
      server.close(() => {
        resolve()
      })
    }),
  }
}

describe('live requests — success path', () => {
  let testServer: TestServer

  beforeEach(async () => {
    testServer = await startTestServer()
  })

  afterEach(async () => {
    await testServer.close()
  })

  it('issues the request, injects auth, and returns the parsed JSON body', async () => {
    const restore = stubExecuteCtx({ core: TEST_CORE_SPEC, restrictions: [parseSingleRule('GET:/forbidden/**')] })
    try {
      mockAuth(testServer.url, 'Bearer host-token')
      const result = await execute(
        `async () => await c8y.postAlarmCollectionResource({ body: { type: 'thing' } })`,
      )

      expect(stripCliTenantMarker(result)).toBe(encode({ ok: true }))
      expect(testServer.requests).toHaveLength(1)
      expect(testServer.requests[0]!.method).toBe('POST')
      expect(testServer.requests[0]!.url).toBe('/alarm/alarms')
      expect(testServer.requests[0]!.headers.authorization).toBe('Bearer host-token')
    } finally {
      restore()
    }
  })

  it('serializes declared query params into the query string', async () => {
    const restore = stubExecuteCtx({ core: TEST_CORE_SPEC })
    try {
      mockAuth(testServer.url)
      await execute(
        `async () => await c8y.getAlarmCollectionResource({ pageSize: 5, withTotalPages: true })`,
      )
      expect(testServer.requests[0]!.url).toBe('/alarm/alarms?pageSize=5&withTotalPages=true')
    } finally {
      restore()
    }
  })

  it('calls derived namespace methods with path substitution and query params', async () => {
    const restore = stubExecuteCtx({ core: TEST_CORE_SPEC })
    try {
      mockAuth(testServer.url)
      const result = await execute(
        `async () => {
          const list = await c8y.getAlarmCollectionResource({ pageSize: 3 })
          const single = await c8y.getAlarmResource({ id: 'alarm 1' })
          return { list, single }
        }`,
      )

      expect(stripCliTenantMarker(result)).toBe(encode({ list: { ok: true }, single: { ok: true } }))
      expect(testServer.requests[0]!.url).toBe('/alarm/alarms?pageSize=3')
      expect(testServer.requests[1]!.url).toBe('/alarm/alarms/alarm%201')
    } finally {
      restore()
    }
  })

  it('allows requests that match the configured allow list', async () => {
    const restore = stubExecuteCtx({ core: TEST_CORE_SPEC, allowRules: [parseSingleAllowRule('GET:/inventory/**')] })
    try {
      mockAuth(testServer.url)
      const result = await execute(
        `async () => await c8y.getManagedObjectCollectionResource({ pageSize: 5 })`,
      )

      expect(stripCliTenantMarker(result)).toBe(encode({ ok: true }))
      expect(testServer.requests[0]!.method).toBe('GET')
      expect(testServer.requests[0]!.url).toBe('/inventory/managedObjects?pageSize=5')
    } finally {
      restore()
    }
  })

  it('does not let sandbox-supplied header params override the configured auth header', async () => {
    const restore = stubExecuteCtx({ core: TEST_CORE_SPEC })
    try {
      mockAuth(testServer.url, 'Bearer host-only')
      await execute(
        `async () => await c8y.getAlarmCollectionResource({ Authorization: 'Bearer agent-injected' })`,
      )

      expect(testServer.requests[0]!.headers.authorization).toBe('Bearer host-only')
    } finally {
      restore()
    }
  })

  it('JSON-encodes object bodies and sets a JSON content-type when absent', async () => {
    const restore = stubExecuteCtx({ core: TEST_CORE_SPEC })
    try {
      mockAuth(testServer.url)
      await execute(
        `async () => await c8y.postAlarmCollectionResource({ body: { type: 'thing' } })`,
      )

      expect(testServer.requests[0]!.body).toBe(JSON.stringify({ type: 'thing' }))
      expect(testServer.requests[0]!.headers['content-type']).toBe('application/json')
    } finally {
      restore()
    }
  })

  it('surfaces non-2xx Cumulocity responses as failed execution', async () => {
    const restore = stubExecuteCtx({ core: TEST_CORE_SPEC })
    try {
      testServer.setResponse({ status: 404, body: { message: 'no such resource' } })
      mockAuth(testServer.url)
      const result = await execute(
        `async () => await c8y.getManagedObjectCollectionResource({})`,
      )

      expect(result).toMatch(/Cumulocity request failed with 404[\s\S]*no such resource/)
      expect(result).not.toContain(BLOCKED_REQUEST_PREFIX)
    } finally {
      restore()
    }
  })
})

// ─────────────────────────────────────────────────────────────────────────
// The safeFetch origin rule routes everything through `/**` (rou3 inside
// @iso4/fetch). Policy lives in mc8yp's own matcher, so the route must pass
// every path and change none. Expected server-side paths were recorded
// against @iso4/fetch 0.1.2 (rou3 0.8) and must hold on later versions.
// ─────────────────────────────────────────────────────────────────────────

describe('safeFetch catch-all route', () => {
  let testServer: TestServer

  beforeEach(async () => {
    testServer = await startTestServer()
  })

  afterEach(async () => {
    await testServer.close()
  })

  const ROUTED_PATHS: Array<[string, string]> = [
    ['/', '/'],
    ['', '/'],
    ['/a', '/a'],
    ['/a/', '/a/'],
    ['/a/b/c/d/e/f/g', '/a/b/c/d/e/f/g'],
    ['/a//b', '/a//b'],
    ['/a.json', '/a.json'],
    ['/.well-known/x', '/.well-known/x'],
    ['/inventory/managedObjects/123/', '/inventory/managedObjects/123/'],
    ['/a%2Fb', '/a%2Fb'],
    ['/a%2fb/c', '/a%2fb/c'],
    ['/a%20b', '/a%20b'],
    ['/a b', '/a%20b'],
    ['/a?x=1', '/a?x=1'],
    ['/a/?x=1&y=2', '/a/?x=1&y=2'],
    ['/?q=$filter=(name eq \'x\')', '/?q=$filter=(name%20eq%20%27x%27)'],
    ['/a/../b', '/b'],
    ['/%2e%2e/x', '/x'],
    ['/a;b=c', '/a;b=c'],
    ['/a:b', '/a:b'],
    ['/a*b', '/a*b'],
    ['/a(b)', '/a(b)'],
    ['/a/**', '/a/**'],
    ['/a-b/c-d', '/a-b/c-d'],
    ['/a%00b', '/a%00b'],
    [`/deep/${'x/'.repeat(200)}`, `/deep/${'x/'.repeat(200)}`],
  ]

  it.each(ROUTED_PATHS)('routes %j unchanged for every method', async (path, expected) => {
    const safeFetch = createCumulocitySafeFetch(testServer.url, {})
    for (const method of ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS']) {
      testServer.requests.length = 0
      await safeFetch.handler(`${testServer.url}${path}`, { method })
      expect(testServer.requests.map((r) => `${r.method} ${r.url}`)).toEqual([`${method} ${expected}`])
    }
  })

  it('still blocks restricted and non-allowed paths before any request is sent', async () => {
    const safeFetch = createCumulocitySafeFetch(
      testServer.url,
      {},
      [parseSingleRule('DELETE:/inventory/**')],
      [parseSingleAllowRule('/inventory/**')],
    )
    await expect(safeFetch.handler(`${testServer.url}/inventory/managedObjects/1`, { method: 'DELETE' })).rejects.toThrow(BLOCKED_REQUEST_PREFIX)
    await expect(safeFetch.handler(`${testServer.url}/alarm/alarms.json`, { method: 'GET' })).rejects.toThrow(BLOCKED_REQUEST_PREFIX)
    await expect(safeFetch.handler(`${testServer.url}/inventory/../alarm/alarms`, { method: 'GET' })).rejects.toThrow(BLOCKED_REQUEST_PREFIX)
    expect(testServer.requests).toHaveLength(0)

    await safeFetch.handler(`${testServer.url}/inventory/managedObjects/1`, { method: 'GET' })
    expect(testServer.requests.map((r) => r.url)).toEqual(['/inventory/managedObjects/1'])
  })

  it('does not route requests to another origin', async () => {
    const safeFetch = createCumulocitySafeFetch(testServer.url, {})
    const otherPort = new URL(testServer.url).port === '1' ? '2' : '1'
    await expect(safeFetch.handler(`http://127.0.0.1:${otherPort}/`, { method: 'GET' })).rejects.toThrow()
    await expect(safeFetch.handler(testServer.url.replace('127.0.0.1', 'localhost'), { method: 'GET' })).rejects.toThrow()
    expect(testServer.requests).toHaveLength(0)
  })
})

// ─────────────────────────────────────────────────────────────────────────
// Restriction / allow rule parsing — unaffected by the sandbox swap.
// ─────────────────────────────────────────────────────────────────────────

describe('restriction & allow rule parsing rejects malicious payloads', () => {
  it.each(INVALID_RESTRICTION_QUERY_PAYLOADS)('reports invalid malicious restriction text: %s', (payload) => {
    expect(parseRestrictionRule([payload])).toEqual({
      parsedRules: [],
      failedRules: [{ rule: payload, reason: expect.any(String) }],
    })
    expect(parseAllowRule([payload])).toEqual({
      parsedRules: [],
      failedRules: [{ rule: payload, reason: expect.any(String) }],
    })
  })
})

// ─────────────────────────────────────────────────────────────────────────
// In-sandbox discovery — codemode.search / codemode.describe / docs.
// ─────────────────────────────────────────────────────────────────────────

describe('in-sandbox discovery', () => {
  it('finds derived methods via codemode.search', async () => {
    const restore = stubExecuteCtx({ core: TEST_CORE_SPEC })
    try {
      mockAuth(TEST_TENANT)
      const result = await execute(
        `async () => {
          const { results } = await codemode.search('retrieve alarms')
          return results.map((r) => r.target)
        }`,
      )
      expect(stripCliTenantMarker(result)).toContain('c8y.getAlarmCollectionResource')
    } finally {
      restore()
    }
  })

  it('accepts multiple query phrasings in one search call', async () => {
    const restore = stubExecuteCtx({ core: TEST_CORE_SPEC })
    try {
      mockAuth(TEST_TENANT)
      const result = await execute(
        `async () => {
          const { results } = await codemode.search(['list alarms', 'retrieve alarms'])
          return results.map((r) => r.target)
        }`,
      )
      expect(stripCliTenantMarker(result)).toContain('c8y.getAlarmCollectionResource')
    } finally {
      restore()
    }
  })

  it('describes a shortlist of methods in one call, capped at 5', async () => {
    const restore = stubExecuteCtx({ core: TEST_CORE_SPEC })
    try {
      mockAuth(TEST_TENANT)
      const result = await execute(
        `async () => {
          const pair = await codemode.describe(['c8y.getAlarmCollectionResource', 'c8y.getAlarmResource'])
          let capError = null
          try {
            await codemode.describe(['a.b', 'a.c', 'a.d', 'a.e', 'a.f', 'a.g'])
          } catch (error) {
            capError = error.message
          }
          return [
            Array.isArray(pair),
            pair.length,
            pair.every((d) => d.kind === 'method'),
            pair[0].content.includes('GetAlarmCollectionResourceInput'),
            capError,
          ].join('|')
        }`,
      )
      const body = stripCliTenantMarker(result)
      expect(body).toContain('true|2|true|true')
      expect(body).toContain('at most 5 targets per call')
    } finally {
      restore()
    }
  })

  it('describes at three altitudes: overview, namespace listing, method types', async () => {
    const restore = stubExecuteCtx({ core: TEST_CORE_SPEC })
    try {
      mockAuth(TEST_TENANT)
      const result = await execute(
        `async () => {
          const overview = await codemode.describe()
          const listing = await codemode.describe('c8y')
          const method = await codemode.describe('c8y.getAlarmCollectionResource')
          return [
            overview.kind,
            listing.kind,
            listing.content.includes('Retrieve all alarms'),
            // A listing carries no types — that is what keeps it affordable.
            listing.content.includes('GetAlarmCollectionResourceInput') ? 'leaked-types' : 'no-types',
            method.kind,
            method.content.includes('GetAlarmCollectionResourceInput'),
          ].join('|')
        }`,
      )
      expect(stripCliTenantMarker(result)).toContain('overview|namespace|true|no-types|method|true')
    } finally {
      restore()
    }
  })

  it('searches and reads prose documentation via docs', async () => {
    const restore = stubExecuteCtx({ core: TEST_CORE_SPEC })
    try {
      mockAuth(TEST_TENANT)
      const result = await execute(
        `async () => {
          const hits = await docs.search('query grammar severity')
          const doc = await docs.read(hits[0].id)
          return doc.text
        }`,
      )
      expect(stripCliTenantMarker(result)).toContain('severity eq MAJOR')
    } finally {
      restore()
    }
  })

  it('omits policy-blocked and excluded operations from discovery', async () => {
    const restore = stubExecuteCtx({
      core: TEST_CORE_SPEC,
      restrictions: [parseSingleRule('DELETE:/alarm/**')],
    })
    try {
      mockAuth(TEST_TENANT)
      const result = await execute(
        `async () => {
          return {
            targets: (await codemode.search('alarms')).results.map((r) => r.target),
            secretTargets: (await codemode.search('secret excluded op')).results.map((r) => r.target),
            deleteIsFunction: typeof c8y.deleteAlarmResource === 'function',
          }
        }`,
      )
      const body = stripCliTenantMarker(result)
      expect(body).not.toContain('deleteAlarmResource')
      expect(body).not.toContain('getSecret')
      expect(body).toContain('deleteIsFunction: false')
    } finally {
      restore()
    }
  })

  it('exposes no fetch surface to the sandbox', async () => {
    const restore = stubExecuteCtx({ core: TEST_CORE_SPEC })
    try {
      mockAuth(TEST_TENANT)
      const result = await execute('async () => typeof fetch')
      expect(stripCliTenantMarker(result)).toBe(encode('undefined'))
    } finally {
      restore()
    }
  })
})

// ─────────────────────────────────────────────────────────────────────────
// execute — high-level behaviour (a successful run returns the Toon-encoded
// function result; any thrown error surfaces as plain text, with
// BLOCKED_REQUEST_PREFIX preserved verbatim so callers can still
// differentiate policy denials from generic failures).
// ─────────────────────────────────────────────────────────────────────────

describe('execute', () => {
  it('returns the successful function result encoded in Toon format', async () => {
    const restore = stubExecuteCtx()
    try {
      mockAuth(TEST_TENANT)
      const result = await execute('async () => ({ ok: true, answer: 42 })')
      expect(stripCliTenantMarker(result)).toBe(encode({ ok: true, answer: 42 }))
    } finally {
      restore()
    }
  })

  it('returns blocked execution as plain text (BLOCKED prefix preserved)', async () => {
    const restore = stubExecuteCtx()
    try {
      mockAuth(TEST_TENANT)
      const result = await execute(
        `async () => { throw new Error(${JSON.stringify(`${BLOCKED_REQUEST_PREFIX}\n\nblocked`)}) }`,
      )
      expect(stripCliTenantMarker(result)).toBe(`${BLOCKED_REQUEST_PREFIX}\n\nblocked`)
    } finally {
      restore()
    }
  })

  it('returns failed execution as plain text', async () => {
    const restore = stubExecuteCtx()
    try {
      mockAuth(TEST_TENANT)
      const result = await execute('async () => { throw new Error("boom") }')
      expect(stripCliTenantMarker(result)).toBe('boom')
    } finally {
      restore()
    }
  })

  it('supports Intl in agent code and the sandbox survives it', async () => {
    const restore = stubExecuteCtx()
    try {
      mockAuth(TEST_TENANT)
      const result = await execute(
        `async () => ({
          date: new Date(0).toLocaleString('de-DE', { timeZone: 'UTC' }),
          number: new Intl.NumberFormat('de-DE').format(1234.5),
        })`,
      )
      expect(result).toContain('1.1.1970')
      expect(result).toContain('1.234,5')
      // The shared sandbox must still be usable afterwards.
      const after = await execute('async () => ({ alive: true })')
      expect(stripCliTenantMarker(after)).toBe(encode({ alive: true }))
    } finally {
      restore()
    }
  })
})

// ─────────────────────────────────────────────────────────────────────────
// No-tenant CLI state — discovery keeps working, live calls fail loudly.
// ─────────────────────────────────────────────────────────────────────────

describe('execute — no active tenant (CLI discovery-only)', () => {
  it('runs discovery against bundled specs and marks the output', async () => {
    const restore = stubExecuteCtx({ core: TEST_CORE_SPEC, auth: undefined })
    try {
      const result = await execute(
        `async () => (await codemode.search('alarms')).results.map((r) => r.target)`,
      )
      expect(result.startsWith('No active tenant — discovery only.')).toBe(true)
      expect(result).toContain('c8y.getAlarmCollectionResource')
    } finally {
      restore()
    }
  })

  it('fails live calls with the missing-auth guidance', async () => {
    const restore = stubExecuteCtx({ core: TEST_CORE_SPEC, auth: undefined })
    try {
      const result = await execute(`async () => await c8y.getAlarmCollectionResource({ pageSize: 1 })`)
      expect(stripCliTenantMarker(result)).toContain('No active tenant set')
    } finally {
      restore()
    }
  })
})

// ─────────────────────────────────────────────────────────────────────────
// Agent-facing hints — explicit coverage so the marker cannot regress
// silently when other behavioural assertions strip it off.
// ─────────────────────────────────────────────────────────────────────────

describe('execute — CLI tenant marker', () => {
  it('prepends "Executed against tenant: <url>" on success in CLI mode', async () => {
    const restore = stubExecuteCtx({ env: 'cli' })
    try {
      mockAuth(TEST_TENANT)
      const result = await execute('async () => ({ ok: true })')
      expect(result.startsWith(`Executed against tenant: ${TEST_TENANT}\n\n`)).toBe(true)
    } finally {
      restore()
    }
  })

  it('prepends the same marker on blocked and failed outputs in CLI mode', async () => {
    const restore = stubExecuteCtx({ env: 'cli' })
    try {
      mockAuth(TEST_TENANT)
      const blocked = await execute(
        `async () => { throw new Error(${JSON.stringify(`${BLOCKED_REQUEST_PREFIX}\n\nblocked`)}) }`,
      )
      expect(blocked.startsWith(`Executed against tenant: ${TEST_TENANT}\n\n`)).toBe(true)
    } finally {
      restore()
    }
  })

  it('does NOT prepend the marker in server mode', async () => {
    const restore = stubExecuteCtx({ env: 'server' })
    try {
      mockAuth(TEST_TENANT)
      const result = await execute('async () => ({ ok: true })')
      expect(result.startsWith('Executed against tenant:')).toBe(false)
    } finally {
      restore()
    }
  })
})

// ─────────────────────────────────────────────────────────────────────────
// Sandbox surface — server-only `sandbox` global (in-memory shell + virtual
// FS), one per MCP session. Disabled by default; a connection must opt in
// via `enableSandbox`. CLI never exposes it regardless.
// ─────────────────────────────────────────────────────────────────────────

describe('sandbox surface', () => {
  it('is absent in CLI mode', async () => {
    const restore = stubExecuteCtx({ env: 'cli' })
    try {
      mockAuth(TEST_TENANT)
      const result = await execute('async () => typeof sandbox')
      expect(stripCliTenantMarker(result)).toBe(encode('undefined'))
    } finally {
      restore()
    }
  })

  it('is absent in server mode without a session id', async () => {
    const restore = stubExecuteCtx({ env: 'server', enableSandbox: true })
    try {
      mockAuth(TEST_TENANT)
      const result = await execute('async () => typeof sandbox')
      expect(result).toBe(encode('undefined'))
    } finally {
      restore()
    }
  })

  it('is absent by default in server mode even with a session id (opt-in required)', async () => {
    const restore = stubExecuteCtx({ env: 'server', sessionId: 's1' })
    try {
      mockAuth(TEST_TENANT)
      const result = await execute('async () => typeof sandbox')
      expect(result).toBe(encode('undefined'))
    } finally {
      restore()
    }
  })

  it('exposes an in-memory shell in server mode once the connection opts in via enableSandbox', async () => {
    const restore = stubExecuteCtx({ env: 'server', sessionId: 's1', enableSandbox: true })
    try {
      mockAuth(TEST_TENANT)
      const result = await execute(
        `async () => {
          await sandbox.writeFile('/n.txt', '3\\n1\\n2\\n')
          const { stdout } = await sandbox.exec('sort -n /n.txt')
          return stdout.trim().split('\\n')
        }`,
      )
      expect(result).toBe(encode(['1', '2', '3']))
    } finally {
      restore()
    }
  })

  it('reads binary buffers back across the bridge', async () => {
    const restore = stubExecuteCtx({ env: 'server', sessionId: 's1', enableSandbox: true })
    try {
      mockAuth(TEST_TENANT)
      const result = await execute(
        `async () => {
          await sandbox.writeFile('/b.bin', 'AB')
          const buf = await sandbox.readFileBuffer('/b.bin')
          return { isU8: buf instanceof Uint8Array, bytes: Array.from(buf) }
        }`,
      )
      expect(result).toBe(encode({ isU8: true, bytes: [65, 66] }))
    } finally {
      restore()
    }
  })

  it('round-trips a Uint8Array through writeFile (iso4 0.3.x)', async () => {
    const restore = stubExecuteCtx({ env: 'server', sessionId: 's1', enableSandbox: true })
    try {
      mockAuth(TEST_TENANT)
      const result = await execute(
        `async () => {
          await sandbox.writeFile('/src.bin', 'hello')
          const buf = await sandbox.readFileBuffer('/src.bin')
          await sandbox.writeFile('/copy.txt', buf)
          return await sandbox.readFile('/copy.txt')
        }`,
      )
      expect(result).toBe(encode('hello'))
    } finally {
      restore()
    }
  })

  it('exposes stat().mtime as epoch millis (Date cannot cross the bridge)', async () => {
    const restore = stubExecuteCtx({ env: 'server', sessionId: 's1', enableSandbox: true })
    try {
      mockAuth(TEST_TENANT)
      const result = await execute(
        `async () => {
          await sandbox.writeFile('/f.txt', 'x')
          const s = await sandbox.stat('/f.txt')
          return { isFile: s.isFile, mtimeType: typeof s.mtime }
        }`,
      )
      expect(result).toBe(encode({ isFile: true, mtimeType: 'number' }))
    } finally {
      restore()
    }
  })

  it('persists files across codemode calls within a session', async () => {
    const restore = stubExecuteCtx({ env: 'server', sessionId: 'sess-keep', enableSandbox: true })
    try {
      mockAuth(TEST_TENANT)
      await execute(`async () => { await sandbox.writeFile('/keep.txt', 'kept'); return 'ok' }`)
      mockAuth(TEST_TENANT)
      const result = await execute(
        `async () => (await sandbox.exists('/keep.txt')) ? await sandbox.readFile('/keep.txt') : 'gone'`,
      )
      expect(result).toBe(encode('kept'))
    } finally {
      restore()
    }
  })

  it('isolates the workspace between sessions', async () => {
    const a = stubExecuteCtx({ env: 'server', sessionId: 'sess-A', enableSandbox: true })
    try {
      mockAuth(TEST_TENANT)
      await execute(`async () => { await sandbox.writeFile('/only-a.txt', '1'); return 'ok' }`)
    } finally {
      a()
    }
    const b = stubExecuteCtx({ env: 'server', sessionId: 'sess-B', enableSandbox: true })
    try {
      mockAuth(TEST_TENANT)
      const result = await execute(`async () => await sandbox.exists('/only-a.txt')`)
      expect(result).toBe(encode(false))
    } finally {
      b()
    }
  })

  it('resets the filesystem with clear()', async () => {
    const restore = stubExecuteCtx({ env: 'server', sessionId: 'sess-clear', enableSandbox: true })
    try {
      mockAuth(TEST_TENANT)
      await execute(`async () => { await sandbox.writeFile('/x.txt', '1'); return 'ok' }`)
      mockAuth(TEST_TENANT)
      const result = await execute(
        `async () => { await sandbox.clear(); return await sandbox.exists('/x.txt') }`,
      )
      expect(result).toBe(encode(false))
    } finally {
      restore()
    }
  })

  it('appears in codemode.describe in server mode, not in CLI', async () => {
    const server = stubExecuteCtx({ core: TEST_CORE_SPEC, env: 'server', sessionId: 's1', enableSandbox: true })
    try {
      mockAuth(TEST_TENANT)
      const result = await execute(
        `async () => {
          const overview = await codemode.describe()
          const surface = await codemode.describe('sandbox')
          const method = await codemode.describe('sandbox.exec')
          return [
            overview.content.includes('sandbox'),
            surface.content.includes('readFileBuffer'),
            method.content.includes('exec'),
          ].join('|')
        }`,
      )
      expect(result).toContain('true|true|true')
    } finally {
      server()
    }

    const cli = stubExecuteCtx({ core: TEST_CORE_SPEC, env: 'cli' })
    try {
      mockAuth(TEST_TENANT)
      const result = await execute(
        `async () => {
          const overview = await codemode.describe()
          const surface = await codemode.describe('sandbox')
          return { inOverview: overview.content.includes('\`sandbox\`'), surfaceRedirects: surface.content.includes('not a known target') }
        }`,
      )
      expect(stripCliTenantMarker(result)).toBe(encode({ inOverview: false, surfaceRedirects: true }))
    } finally {
      cli()
    }
  })
})
