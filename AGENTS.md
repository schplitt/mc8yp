# AGENTS.md

## Project Overview

**mc8yp** is a Cumulocity IoT MCP server.

The project exposes a single code-mode tool to AI agents instead of a large fixed toolset:

- `codemode` runs an async JavaScript function in a sandbox where API discovery, documentation search, and typed live API calls are all available as globals:
  - `codemode.search(query)` / `codemode.describe(target?)` — ranked method search and on-demand TypeScript interface rendering over operations derived from the OpenAPI specs
  - `docs.search(query, opts?)` / `docs.read(id)` — MiniSearch-backed fuzzy full-text search over spec prose (tag docs like query-language grammars, info blocks, operation/parameter descriptions)
  - `c8y` (core, always present) plus one namespace per service available on the tenant (e.g. `dtm`) — one typed method per derived operation. Namespaces are the COMPLETE sandbox surface: there is no raw-request escape hatch, and the backing protocol (OpenAPI vs MCP) is deliberately invisible to the agent
  - services that declare `exposeMcpServers` in their manifest are wrapped from their **MCP server** instead (one typed method per MCP tool) — MCP is preferred over the OpenAPI spec when a service has both, with a per-connection opt-out (`mc8yp-no-mcp` header / `noMcp` query / `--no-mcp` CLI flag) that falls back to the spec
  - **external MCP servers** supplied by the connection itself (`mc8yp-mcp-server` header, repeatable, JSON per entry; `--mcp-server` CLI flag) get a namespace too — absolute URL, their own credentials, tenant-independent, scoped to that connection/session
  - `sandbox` (**server mode only, opt-in — disabled by default**) — an in-memory shell + virtual filesystem (`just-bash`, core shell only: `jq`/`awk`/`grep`/`sed`/`sort`/`sqlite3`, no network, no host FS) for wrangling fetched data. Mirrors [Flue's `SandboxApi`](https://flueframework.com/docs/api/sandbox-api/) plus an mc8yp-only `clear()`. One sandbox per MCP session (persists across codemode calls, keyed by `ctx.sessionId`), idle-evicted after 15 minutes; nothing touches disk. A connection only gets it after opting in via the `mc8yp-enable-sandbox` header / `enableSandbox` query param — a general-purpose shell + virtual FS is a bigger blast radius than any single typed API call, so it must be explicitly requested. CLI mode never exposes it regardless — local harnesses bring their own file I/O. Backed by a swappable adapter so the provider can change later.
- `status` is available only in CLI mode: it lists the active tenant, stored credentials, and the API namespaces currently visible. It accepts `{ refresh: true }` to force a fresh API discovery on demand (noop when no tenant is active). Server mode has no in-protocol equivalent yet — use the `POST /refresh-apis` HTTP route for ops-driven refresh; an in-protocol server-side flow will land in a separate PR.

The repository supports two runtime modes:

- **CLI mode** for local MCP usage over stdio, with credentials stored in the operating system keyring
- **Microservice mode** for deployment inside Cumulocity, exposing an HTTP MCP endpoint and using request auth plus platform configuration

## Architecture

```text
src/
  index.ts                    HTTP/microservice entrypoint
  server.ts                   Shared MCP server factory
  global.d.ts                 Global runtime declarations
  types.ts                    Shared public types
  cli/
    index.ts                  CLI entrypoint and stdio transport
    tenant-context.ts         Active-tenant context (auth header, specs, TFA expiry) + pre-run TFA renewal
    tfa-session.ts            TFA session renewal via a local h3 page sent by URL-mode elicitation (URL in the error as fallback), Bearer/Basic @c8y/client factory
    subcommands/
      creds.ts                Credential command group
      subcommands/
        add.ts                Store tenant credentials
        list.ts               List stored credentials
        remove.ts             Remove stored credentials
  codemode/
    execute.ts                Sandbox runtime: module assembly, host-side request dispatch, safeFetch wiring
    derive-operations.ts      OpenAPI spec → derived typed operations (cached by spec identity)
    namespaces.ts             Per-connection namespace assembly with policy filtering
    describe.ts               codemode.describe rendering (overview / namespace listing / method types)
    method-search.ts          MiniSearch-backed fuzzy method search (codemode.search), index cached per tenant
    docs-index.ts             Host-side MiniSearch index over spec tag topics + overviews (docs.search / docs.read)
    external-mcp-session.ts   Per-session tool-list cache for connection-supplied MCP servers (15-min idle TTL)
    session-eviction.ts       Server-only: InfoSessionManager wrapper evicting a session's sandbox + external tool lists on clean client DELETE
    operation-naming.ts       Method naming policy: sanitized operationId, readable method+path synthesis fallback
    type-render.ts            JSON Schema → TypeScript declaration rendering
    sandbox/
      types.ts                Swappable `SandboxAdapter` contract (Flue `SandboxApi` shape) + `SandboxFileStat`
      just-bash-adapter.ts    just-bash backend: in-memory shell + virtual FS, core shell only (no network/python/js)
      index.ts                Per-session store (keyed by ctx.sessionId) + 15-min idle eviction, `sandbox` host-module leaf (HostModuleObject), mtime→epoch-ms conversion
  ctx/
    auth.ts                   Per-request auth context for server mode
  prompts/
    codemode.ts               `code-mode-guide` prompt
    index.ts                  Prompt registration
  tools/
    codemode.ts               `codemode` tool definition
    status.ts                 `status` tool (CLI only: active tenant + stored credentials + visible namespaces + on-demand refresh)
    index.ts                  Tool registration
  types/
    mcp-context.ts            MCP custom context shape
  utils/
    capability-discovery.ts          Per-tenant live capability discovery (OpenAPI specs + MCP servers) with 30-min refresh cache
    external-mcp.ts           Connection-supplied MCP server config: header collection, JSON entry parsing/validation, auth headers, transport
    external-mcp-resolve.ts   Configure-time resolution for those entries: namespace derivation, collision classification, uncached handshake (POST /resolve-mcp-servers)
    auth.ts                   Authorization header parsing for server mode
    c8y-types.ts              Cumulocity-specific shared types
    client.ts                 Auth/header resolution for live requests
    credentials.ts            OS keyring credential storage and lookup
    mcp-client.ts             Minimal streamable-HTTP MCP client (tools only, no elicitation/sampling)
    restriction-matcher.ts    Restriction compilation and path matching helpers
    restrictions.ts           Restriction parsing, query handling, and the noMcp opt-out
    schema.ts                 Shared schema helpers
    capability-resolution.ts        `resolveCapabilities` plus the shared `Spec`/`PathItem`/`OperationInfo` types
test/
  excute.test.ts              Integration tests against the real sandbox (dispatch, policy, discovery, markers)
  derive-operations.test.ts
  describe.test.ts
  docs-index.test.ts
  method-search.test.ts
  type-render.test.ts
  mcp-namespaces.test.ts      MCP namespace assembly, prefer-MCP rule, noMcp parsing, describe rendering
  e2e-mcp.test.ts             Full middleman e2e: MCP client → mc8yp over HTTP → sandbox → mock downstream MCP (tmcp+srvx)
  restriction-core.test.ts
  restrictions.test.ts
  restrictions.bench.ts
  external-mcp.test.ts        External MCP config parsing, namespace assembly, per-session tool-list cache
  external-mcp-resolve.test.ts  Namespace derivation, collision classification (reserved/tenant/duplicate), probe outcomes
openapi.json                 Self-describing OpenAPI for mc8yp's non-MCP HTTP surface (/refresh-apis, /resolve-mcp-servers, /stats, /health); referenced from cumulocity.json so the deployed microservice is discoverable via the standard openApiSpec discovery flow
openapi/
  core/
    release.json             Bundled latest Cumulocity core OpenAPI snapshot
    2026.json                Bundled 2026 Cumulocity core OpenAPI snapshot
    2025.json                Bundled 2025 Cumulocity core OpenAPI snapshot
    2024.json                Bundled 2024 Cumulocity core OpenAPI snapshot
openapi-builds.json           Build matrix plus download URLs for bundled OpenAPI sources
scripts/
  cumulocity.mjs             Updates cumulocity.json metadata from package.json
  package-microservices.mjs  Builds versioned Docker-based Cumulocity release zips
tsdown.config.ts              CLI/server build configuration plus the `#core-openapi` virtual module plugin
src/openapi-modules.d.ts      Ambient type declarations for the `#core-openapi` virtual module
```

### Runtime Flow

#### CLI mode

1. `src/cli/index.ts` parses CLI arguments and access-policy flags (`-r`, `--restrict`, `--restriction`, `-a`, `--allow`, and `--allowed`), plus the repeatable `--mcp-server` flag carrying one external MCP server as JSON (a malformed entry is a startup error).
2. It accepts `--spec` / `-s` to select the bundled core-versioned OpenAPI build the `c8y` namespace derives from.
3. It sets `globalThis.executionEnvironment = 'cli'`.
4. It exposes credential lookup helpers on `globalThis` for tools and subcommands.
5. It starts the shared MCP server over stdio transport.
6. `creds add` uses `@clack/prompts` so password entry is masked instead of echoed through the terminal prompt.

#### Microservice mode

1. `src/index.ts` starts the HTTP server and exposes `/mcp`, `/refresh-apis`, `/resolve-mcp-servers`, `/stats`, `/health` and `/openapi.json`.
2. It sets `globalThis.executionEnvironment = 'server'`.
3. It extracts auth from request headers, restrictions from `restriction`, `restrict`, and `r` query parameters plus the `mc8yp-restriction` header, and allow rules from `allowed`, `allow`, and `a` query parameters plus the `mc8yp-allow` header. External MCP servers come from the `mc8yp-mcp-server` header only (no query equivalent — the value carries credentials); a malformed entry is a 400, not a silent skip.
4. It stores auth in request-local context and forwards the request to the shared MCP server.
5. It configures the HTTP transport in POST-only mode (`disableSse: true`) because the optional long-lived GET/SSE channel proved unstable behind Cumulocity microservice ingress.

#### Shared MCP surface

- `src/server.ts` creates the MCP server, registers tools and prompts, and conditionally enables `status` and `set-active-tenant` only in CLI mode.
- `openapi/core/` contains the bundled core OpenAPI snapshots consumed by the build. Core is the ONLY bundled spec: every service (DTM included) comes from live discovery.
- `src/tools/codemode.ts` defines the `codemode` tool.
- `src/prompts/codemode.ts` defines the `code-mode-guide` prompt.

## Codemode Behavior

`src/codemode/execute.ts` is the main control surface for sandbox execution.

- The runtime uses [`@iso4/sandbox`](https://www.npmjs.com/package/@iso4/sandbox) (>= 0.11.0) — a V8-isolate sandbox running in a separate Rust subprocess — with a 24 MB memory limit (one cap for the JS heap and buffer memory together since 0.10; kept small because the isolate memory ceiling counts against iso4's container admission line derived from the microservice's 512M cgroup limit), 50 s CPU / 120 s wall time, and 200 bridge calls per run. A single lazy-initialised `Sandbox` is shared across all `codemode` calls; iso4 multiplexes concurrent runs onto shared connections and spreads them over its own isolate slots.
- **`createSandbox()` takes no options and must stay that way.** Since 0.6.0 the runtime derives its concurrency from the shape of the runs it is serving and follows the workload; pinning `maxConcurrentRuns` freezes that at a number measured on someone else's hardware, and an explicit value that promises more concurrent heap than the container can hold earns a stderr warning from iso4. The same applies to `hostReserveMb` (the host's share of the container limit, 128 MB by default) and `memoryBudgetMb`: the defaults are container-aware, and mc8yp's own resource limits are the per-run `SANDBOX_LIMITS` in `execute.ts`, not runtime-wide capacity knobs.
- Execution is module-based, not string-preamble-based: a **static entry module** imports the `mc8yp:api` host module and the `mc8yp:agent` source module, wires the API exports onto `globalThis` (`codemode`, `docs`, one global per namespace), and calls the agent function. The agent's code is wrapped into its own ESM module (`mc8yp:agent`) — the only string interpolation left in the pipeline.
- `mc8yp:api` is an iso4 **host module**: a plain object whose function leaves become bridge stubs inside a generated ESM module. Its shape is `{ codemode: { search, describe }, docs: { search, read }, namespaces: { c8y: { <method>..., request }, ... } }`, assembled per run by `buildApiModule`.
- Every live call on an OpenAPI-backed namespace dispatches host-side through `performRequest`, which builds the URL and invokes the `createSafeFetch` handler directly; MCP-backed methods dispatch through the per-run `McpHttpClient` session. The safeFetch middleware injects auth headers (last write wins so the agent cannot override), evaluates restriction/allow rules, and parses/unwraps responses. The sandbox has **no fetch surface at all**.
- `createLiveCalls` takes a `TenantTransport` that is EITHER a resolved tenant transport OR `{ error }`. Tenant-bound dispatch (`operation`, tenant MCP tools) throws that message; external MCP namespaces still dispatch, because they carry their own credentials and never touch the tenant. That is why a CLI session with no active tenant can still call an external MCP server.
- Operation derivation (`deriveOperations`) is cached in a WeakMap by spec object identity and MUST stay policy-independent; per-connection policy filtering happens in `buildNamespaces` at namespace-assembly time. The docs index (`getDocsIndex`) is likewise cached by resolved-specs identity with policy applied at query time via an `isHidden` predicate.
- Operations annotated `x-mc8yp-exclude: true` in a spec are skipped by derivation and the docs index. With no escape hatch, exclusion is absolute for the sandbox.
- Input code is normalized before execution so fenced code blocks can still run.
- In CLI mode with no active tenant, execution degrades instead of failing: discovery (search/describe/docs) works against the bundled reference specs while the live-call dispatchers throw the missing-auth error.

### MCP Server Wrapping

- Discovery reads `exposeMcpServers` from application manifests (only `type: "http"` entries; first valid entry per contextPath wins; mc8yp's own contextPath is skipped to prevent recursion) and fetches each server's tool list during the discovery run — namespace building needs no live round-trips. Tool CALLS at runtime always run as the end user (auth forwarded when `sendAuthentication`), via one lazily-opened MCP session per namespace per run, closed after the run.
- **Prefer-MCP rule**: a service with both `exposeMcpServers` and `openApiSpec` is wrapped as an MCP namespace and its spec is skipped. The per-connection `noMcp` opt-out flips it back to the spec; an opted-out service with no spec gets no namespace. Resolution keeps BOTH views in `TenantCapabilities` so the choice happens per connection in `buildNamespaces`.
- The cached method index covers the UNION of the MCP-preferred and spec views, so any connection's visible-targets predicate finds its methods; the docs index is built from the spec view only (MCP tools carry no tag docs).
- `src/utils/mcp-client.ts` is a deliberate minimal client: initialize (EMPTY capability set — no elicitation, no sampling, no roots), tools/list with cursor pagination, tools/call with result unwrap (structuredContent → joined-text JSON parse → raw; `isError` throws). Spec-compliant downstream servers therefore never send server→client requests; a non-compliant one gets a JSON-RPC error naming the limitation. Elicitation/sampling pass-through is future work (suspend/resume via durable isolates).
- **Policy gap (documented)**: path-based restriction/allow rules do NOT apply to MCP tools — they have no METHOD:path identity. The `noMcp` opt-out is currently the only per-connection lever for MCP namespaces.
- **The backing protocol is invisible to the agent by design**: no `kind` field in search results, no protocol markers in describe/overview output, no per-namespace escape hatches (`request` and `callTool` were removed — MCP's `tools/list` is complete by protocol, and the OpenAPI hatch carried no knowledge the agent lacks). Search entries for MCP-backed methods simply omit `httpMethod`/`apiPath`. What backs a namespace is a host concern.
- **PROVENANCE, however, IS visible** — the one deliberate carve-out from the rule above. `codemode.describe()` labels an external namespace `EXTERNAL MCP server at <url> — configured for this connection, NOT part of this tenant`, and the method-level describe repeats it ("calls go to that host with its own credentials; tenant credentials are never sent"). OpenAPI-vs-MCP is an implementation detail the agent cannot act on; tenant-vs-third-party is a trust and data boundary it must be able to report on. The method-level repetition is not redundant: search can take the agent straight to a method without it ever reading the overview. Search results stay uniform (`namespace` is enough to map a hit back to a labelled namespace).

### External (Connection-Supplied) MCP Servers

Servers the CONNECTION brings, not the tenant: `mc8yp-mcp-server` header (repeatable, one JSON object per entry, or a JSON array in one header) and the CLI's repeatable `--mcp-server`. Entry shape `{ name, url, token?, headers?, description? }`.

- `src/utils/external-mcp.ts` owns collection, parsing/validation, the auth-header shape (`token` → `Authorization: Bearer <token>`, then `headers` so an explicit entry can override), and `createExternalMcpFetch` (plain `fetch` against the absolute URL). It is the analogue of `restrictions.ts` for this option and is deliberately a separate file — none of it is path-rule parsing.
- **Header-only, no query parameter.** Every other connection option also accepts a query param; this one does not, because the value carries a bearer token and query strings land in access logs and proxy traces. Do not "complete the pattern" by adding one.
- **Fail loud on malformed entries**: 400 in server mode, startup error in CLI. Skipping silently would leave the agent without a namespace the operator believes it has, with nothing pointing at the typo. A well-formed but UNREACHABLE server is different: it is reported to the agent in the `codemode.describe()` overview (`externalFailures` → `renderOverview`) and retried on the next call.
- **Tool lists come from `src/codemode/external-mcp-session.ts`**, cached per `(sessionId, config)` with a 15-minute idle TTL — same shape and same three eviction paths as the sandbox store (idle timer, clean client DELETE, process exit). Rotating a token or changing a URL changes the cache key, so it re-handshakes. Failures are never cached. Without this cache, every codemode call would pay `initialize` + `tools/list` per external server.
- **Namespace assembly appends them last and never lets them displace a tenant namespace** (name collision → skipped with a warning). `parseExternalMcpServers` additionally rejects `RESERVED_NAMESPACES` outright, so a header cannot impersonate `c8y`/`sandbox`/`codemode`/`docs`. Names are validated as JS identifiers rather than sanitized, so the agent-visible global is exactly what was configured.
- **`sendAuthentication` is hardcoded `false`** for these namespaces and tenant auth is never forwarded — a third-party host must not receive tenant credentials. They are also tenant-INDEPENDENT: dispatch works with no active tenant.
- **`noMcp` does not apply.** That opt-out selects between a service's MCP and OpenAPI views; an external server has no spec view to fall back to.
- **Egress is deliberately unrestricted** (owner's call, 2026-08-18): any host, `http` or `https`, no allowlist, no private-range blocking, `pinDns` not involved — external calls do not go through `createCumulocitySafeFetch` at all. The trade-off is recorded in README: whoever can set headers on the deployment can make it issue requests to any address it can reach. If this ever needs tightening, the single choke point is `createExternalMcpFetch`.
- **`POST /resolve-mcp-servers` is the configure-time counterpart** (`src/utils/external-mcp-resolve.ts`, documented in `openapi.json`). It takes the same entries with a FREE-FORM `name`, derives the namespace each would be mounted under (`deriveExternalMcpNamespace` → `sanitizeToolName`, the same rule contextPaths get), classifies namespace collisions (`reserved` / `tenant` / `request`), and handshakes what is left — returning the tool list the agent would actually see. It exists because three things a header-building consumer needs are only knowable in here: the derivation, the tenant's namespace set, and the MCP auth semantics of these entries. Four rules hold it together:
  - **It reuses `validateExternalMcpEntry`** (the header path's own validator, exported for exactly this). A route that green-lights an entry the header then 400s would be worse than no route.
  - **The runtime contract is unchanged.** Derivation is configure-time only: a caller resolves a display name once, stores the returned `namespace`, and keeps sending it verbatim, so the agent-visible global cannot shift when the derivation is refined. The header still validates `name` as an identifier and uses it as given — do NOT make it derive.
  - **The handshake is `probeExternalMcpServer`, which bypasses the session cache** in both directions: an operator asking "does this token work" must not be answered from a 15-minute-old tool list, and a candidate that may never be saved must not seed the cache.
  - **A tenant-collision verdict needs discovery**, which can legitimately be unavailable. `tenantNamespaces: null` plus a `warnings` entry says the check did not run; reporting a namespace as free when nobody looked is the failure this route exists to remove. When nothing is warmed yet the route discovers on demand (service user, like `/refresh-apis`) rather than guessing.
- **Method index**: external methods are connection-scoped, so they must NOT enter the per-tenant `getMethodIndex` WeakMap. `execute` reuses the cached tenant items and re-indexes them together with the external ones via the uncached `buildMethodIndex` — only when external servers are actually configured. The docs index is untouched (MCP tools carry no tag docs).

### Bundled OpenAPI Selection

There is exactly one virtual module:

- **`#core-openapi`** — the always-available core spec. Exports `specs`, `getCoreOpenApiSpec()`, `getCoreOpenApiVersion()`, `setCoreOpenApiVersion()`, `getCoreOpenApiLabel()`. Core is the only spec with a fixed namespace name (`c8y`, `CORE_NAMESPACE` in `src/codemode/namespaces.ts`).

It returns `Spec`-typed data (not `unknown`); the `Spec`/`PathItem`/`OperationInfo` types live in `src/utils/capability-resolution.ts` and are referenced from `src/openapi-modules.d.ts`.

**Only core is bundled.** Core is not a microservice, so discovery cannot find it. Every service spec comes from live discovery — a `#bundled-services` registry that shipped DTM as an offline fallback was removed because discovery covers it. Do not reintroduce bundled service specs; a service that publishes no spec or MCP server on a tenant should get no namespace there. The DTM snapshot survives only as a test fixture (`test/fixtures/dtm-openapi.json`) standing in for a real discovered service spec in `test/real-spec.test.ts` and `test/openapi-preprocessor.test.ts`; it is not refreshed by `scripts/update-openapi.mjs`.

Build-time behaviour:

- For the CLI build the core plugin inlines all `openapi/core/*.json` snapshots and `setCoreOpenApiVersion` switches between them at runtime.
- For each server build, the plugin inlines exactly the core version configured for that build, taken from `builds[].apis.core`.
  - Types for the virtual module live in `src/openapi-modules.d.ts`; no `tsconfig.paths` entry is needed.
  - `openapi-builds.json` is the source of truth for both the download URLs used by `scripts/update-openapi.mjs` and the server build/package matrix used by `tsdown.config.ts` and `scripts/package-microservices.mjs`.
  - `tsdown.config.ts` emits one server bundle per supported build version into `.output/<version>/`.
  - `scripts/package-microservices.mjs` turns those built server outputs into one Docker-based zip per build, for example `mc8yp-core-2026-v2.x.x.zip`.
  - The packaging script writes a temporary generated Dockerfile under `.c8y/`, builds from the repository root, copies the selected `.output/<version>/` bundle into `/app/server/`, and installs production dependencies inside the Linux image with pnpm before copying them into the runtime stage.
  - The packaging script builds Docker images for `linux/amd64` by default so release zips created on Apple Silicon remain deployable in typical Cumulocity environments; override with `DOCKER_PLATFORM` only when you intentionally need a different target.

### The Sandbox Surface

- `codemode` expects an async JavaScript function expression and returns successful results in Toon format.
- Discovery, documentation, and live calls compose inside one run: `codemode.search` → `codemode.describe` → `c8y.<method>({...})` without leaving the sandbox.
- Namespace names: `c8y` for core (always present) plus `sanitizeToolName(contextPath)` per available service. An unavailable service simply has **no global** — agent code checks `typeof dtm !== 'undefined'` before reaching into an optional surface.
- Method names come from `operationName` in `src/codemode/operation-naming.ts`: the sanitized `operationId` when present (all bundled specs have full coverage; Cumulocity's convention embeds the HTTP verb, e.g. `getAlarmCollectionResource` vs `postAlarmCollectionResource` on the same path), otherwise a readable camelCase synthesis from method+path where `{param}` segments become `By<Param>` (`GET /alarm/alarms/{id}` → `getAlarmAlarmsById`). Method input is a single flat object: path/query/header parameters as top-level keys, request payload under `body`. Output types render from the first 2xx JSON response schema.
- Rendered property JSDoc carries the description plus one compact tag line: `@minimum`/`@maximum`, `@example`, and `@format` (e.g. `@format c8y:query`, the docs.search hook). Deliberately excluded: `@default`, `@minLength` (113× `minLength: 1` noise in core), and `@explode` — serialization is handled host-side, so the tag would only invite the agent to pre-encode values.
- Query serialization honours per-parameter `explode`: arrays for `explode: false` params (nearly all Cumulocity multi-value params — the spec prose says "comma-separate the values") are comma-joined into one key by `toRequest`; the OpenAPI default stays repeated keys.
- Reserved namespaces: `codemode`, `docs`, `c8y`, `cumulocity` (`RESERVED_NAMESPACES`); reserved method name per namespace: `request`. Colliding services/operations are skipped with a warning.
- `codemode.describe` resolves at three altitudes: no target → namespace overview (`kind: 'overview'`), `"<ns>"` (or `"<ns>."`) → a one-line-per-method **listing** (`kind: 'namespace'`), `"<ns>.<method>"` or a bare method name → full types (`kind: 'method'`). Anything else redirects to search. A namespace name wins over a method that happens to share it; the method stays reachable as `<ns>.<method>`.
- Listing lines carry the **fully-qualified callable target** (`c8y.getAlarmCollectionResource`, `asset_svc.get_assets`) — the same string `codemode.search` returns as `target` and `describe` accepts, so the agent never has to reassemble the callable name from a bare method name plus the header. It costs ~4 chars × 251 lines on core.
- Beyond the target, a listing is deliberately **`METHOD /path` + `summary` only — never `description`**. That is the cost control: all 251 core operations render in ~30k chars (~7.5k tokens), where 251 full typed blocks would flood context. `test/real-spec.test.ts` pins both the one-line-per-operation invariant and a 40k-char budget; if a format change blows past it, change the format rather than the number. OpenAPI listings are grouped by each operation's FIRST declared tag (in order of first appearance, so every method appears exactly once) because the spec's own tags are the domain structure the agent is looking for — the group names double as `docs.read("<ns>::topic::<group>")` ids. MCP namespaces list flat (tools carry no tags) and their tool descriptions are clipped to 200 chars (`MCP_LISTING_DESCRIPTION_LIMIT`) rather than the 220 used for namespace descriptions — third-party servers routinely ship multi-paragraph tool prose where an OpenAPI `summary` is one line, so one server must not be able to dominate a listing. The clip is listing-only; `describe("<ns>.<tool>")` still renders the full description. Usage hints render ABOVE the listing: the agent must read how to go deeper before reading hundreds of lines.
- `namespaceHeadline` is shared by the overview and the listing header on purpose — the external-MCP provenance label is a trust boundary and must not drift between the two surfaces. The listing repeats the full "tenant credentials are never sent" note for external namespaces, for the same reason the method-level render does: search can take the agent straight there without it ever reading the overview.
- Policy-blocked operations are omitted from namespaces, search results, describe output, and docs hits; blocked live requests additionally fail in the middleware before network access (two layers, both required — the second covers template-vs-concrete path gaps, e.g. a rule targeting a concrete id that the templated method's visibility check cannot see).
- The set of operation keys walked during derivation/doc-indexing is `OPERATION_KEYS` in `derive-operations.ts`, derived from the shared `HTTP_METHODS` constant in `src/utils/restrictions.ts` (which includes the new `QUERY` method) — one source of truth for spec walking and restriction parsing.
- `docs.search` contains ONLY tag topics and spec info overviews — endpoints contribute nothing to the docs index. Per-endpoint prose (operation description, parameter docs) is delivered by `codemode.describe("<ns>.<method>")`, and finding endpoints is `codemode.search`'s job. The discovery chain for domain syntax is: param JSDoc says "details in Query language" → the agent turns that phrase into `docs.search("query language")` → the topic title match ranks first → `docs.read` returns the grammar (pinned by a real-spec test). No cross-reference/anchor tracing exists by design.

### The Sandbox Scratch Surface (`sandbox`)

**Server mode only, and disabled by default.** A non-tenant compute surface for agent data-wrangling, deliberately isolated from the live request path: no network, no host filesystem, never reaches Cumulocity. In CLI mode the `sandbox` global does not exist at all — local agent harnesses bring their own file I/O, so it would be dead weight. `execute()` builds it only when `custom.env === 'server'`, a `ctx.sessionId` is present, AND the connection has opted in via `custom.enableSandbox`; otherwise `buildApiModule` omits the key and the global is absent.

- **Opt-in, not opt-out.** The `mc8yp-enable-sandbox` header or `enableSandbox` query param (`collectServerEnableSandboxSources` / `parseEnableSandbox` in `src/utils/restrictions.ts`, same source file as the restriction/allow/noMcp parsing) enables the sandbox for a connection; without it, no `sandbox` global exists. Parsed once per request in `src/index.ts` into `ctx.custom.enableSandbox` (a plain boolean — unlike `noMcp` there is no per-service scoping, since a connection has exactly one sandbox), and read at the `buildSandboxApi` call site in `execute.ts`. This is a deliberate breaking change from an earlier design where the sandbox was built by default (with an opt-out): a general-purpose shell is a bigger blast radius than any single typed API call, so a deployment must explicitly turn it on rather than explicitly turn it off.
- **Adapter seam.** `src/codemode/sandbox/types.ts` defines `SandboxAdapter`, kept intentionally identical to Flue's `SandboxApi` so the backend is swappable. `just-bash-adapter.ts` is the only backend today (`new Bash({ cwd: '/' })`, core shell only — `network`/`python`/`javascript` all default-off). The adapter stays Flue-pure; mc8yp-specific concerns live one layer up. `cwd: '/'` matters: just-bash resolves `fs.writeFile('foo')` against `/` but defaults the _shell_ cwd to `/home/user`, so without this a relative `writeFile` then `exec('cat foo')` would miss each other.
- **`clear()` is NOT part of the adapter contract.** It is an mc8yp-only convenience on the agent-facing `sandbox` global, implemented in `index.ts` by swapping the session's adapter instance — trivial to remove later without touching the seam.
- **One sandbox per MCP session, idle-evicted.** `index.ts` keeps a `Map<sessionId, { adapter, timer }>`. `ctx.sessionId` (from the HTTP transport — echoed `mcp-session-id` header, else a generated UUID) is the key, so files persist across `codemode` calls within a session. Two eviction paths: (1) a per-session 15-minute idle timer (`IDLE_TTL_MS`, reset on every use, `unref`'d) — the guarantee, covering sessions that go quiet or whose client never sends a clean DELETE; (2) clean close — the transport calls `sessionManager.info.delete(id)` on client `DELETE /mcp`, and `src/codemode/session-eviction.ts` wraps the in-memory info manager (wired in `src/index.ts`) so that drops the sandbox — and the session's cached external MCP tool lists — immediately. `process.once('exit')` calls `disposeAllSandboxSessions()`. Nothing is written to disk. Cross-call persistence depends on the client echoing `mcp-session-id`; a client that doesn't gets a fresh session per call (harmless, TTL-reaped).
- **`sandbox` is in `RESERVED_NAMESPACES`** so neither a discovered service contextPath nor a header-supplied external MCP server name can shadow it.
- **Framed as a workspace, not a queried namespace — this altitude matters.** The sandbox is the agent's environment (where files live, where data is processed), NOT another API to discover. Framing it purely as a `describe()` peer led agents to treat it as an optional API they didn't need and dump files to chat instead of saving them. So it is surfaced at two levels: (1) `codemode.describe()` lists it (only when actually enabled for the run — `renderOverview`'s `sandboxEnabled` param mirrors whether `sandboxApi` was built) and `describe("sandbox")` returns the full interface (single constant `SANDBOX_INTERFACE_TS` in `sandbox/types.ts`, shared by describe + prompt + tool description), and (2) a **purpose** note ("this is where you save files / process data") in the always-read `codemode` tool description (`getSandboxNote`, rendered for `env === 'server'`) and in the `code-mode-guide` prompt (gated on `env === 'server' && custom.enableSandbox`, since the prompt handler runs per-request and can see the connection's actual opt-in state). The note is deliberately about _purpose_, not procedure. Earlier (pre-opt-in) attempts at procedural prose — guard with `typeof`, always `await`, not `bash` — made agents defensive and were reverted; now that the sandbox is genuinely absent for connections that have not opted in, the static tool description (built once per `env`, not per-connection) DOES tell the agent to check `typeof sandbox !== 'undefined'` before using it, same as an optional service namespace.
- **iso4 bridge type support (issue [#9](https://github.com/schplitt/iso4/issues/9), fixed in 0.3.x).** 0.3.x resolved the `Uint8Array` sandbox→host corruption, so `writeFile(path, <Uint8Array>)` and the `readFileBuffer` → `writeFile` round-trip work with no shim. `Date` is now _rejected_ by the wire codec (throws), so `stat().mtime` is deliberately converted to epoch **milliseconds** at the host-module leaf in `index.ts` (NOT in the Flue-pure adapter) before crossing the bridge — matched by `SANDBOX_INTERFACE_TS` declaring `mtime: number`. This is the only remaining bridge-driven deviation from Flue's `SandboxApi`.

### Restrictions

Restrictions and allow rules both use the format `[METHOD:]<path-pattern>`.

- Restrictions are deny rules.
- Allow rules are allow-list entries. When any allow rule exists, requests must match at least one allow rule unless a restriction blocks them first.
- Restrictions take priority over allow rules.
- In microservice mode, prefer the project-scoped `mc8yp-restriction` and `mc8yp-allow` headers for HTTP policy transport; repeated headers and comma-separated values are both accepted.
- Services that publish no spec or MCP server on the tenant simply get no namespace. The connection-level restriction/allow policy is the only access layer above the Cumulocity API itself.

The restriction system is implemented in two places:

- `src/utils/restrictions.ts` parses both deny rules and allow rules and handles CLI/query input.
- `src/utils/restriction-matcher.ts` owns rule compilation, path matching, and restriction-vs-allow precedence.
- Enforcement lives on the host in two spots: `buildNamespaces` (`src/codemode/namespaces.ts`) filters blocked operations out of discovery, and the safeFetch middleware in `src/codemode/execute.ts` calls `evaluateAccessPolicy` before any HTTP request leaves the host. Discovery filtering is a UX optimization; the middleware is the actual security boundary.

## Authentication And Credentials

### CLI mode

- Credentials are stored with `@napi-rs/keyring` in the OS credential manager.
- `src/utils/credentials.ts` is the source of truth for storing, listing, resolving, and deleting tenant credentials.
- Stored credentials are normalized by tenant URL.
- User/password credentials may resolve and persist the tenant ID if it is not provided.
- **TFA users** get an OAI-Secure token instead of Basic auth. `setStoredC8yAuth` resolves the tenant ID with a plain `fetch` to `/tenant/currentTenant`; a 401 whose message mentions TFA throws `TfaRequiredError`, which `creds add` catches to prompt for the code and call `requestTfaSession` (`POST /tenant/oauth/token`, form `grant_type=PASSWORD` + `tfa_code`; expiry read from the JWT `exp`). The keyring entry then carries `tfaSession: { token, expiresAt }` (epoch ms) alongside the password, and `createC8yAuthHeaders` sends `Bearer` whenever `tfaSession` is present.
- **TFA renewal** lives in `src/cli/tfa-session.ts`. `getFreshCliCredentials` re-reads the keyring (so a `creds add` from another terminal is picked up live) and, within `TFA_REFRESH_MARGIN_MS` (5 min) of expiry, opens a local page where the user enters the new code, then renews with the stored password. **The code never goes through the MCP client** (the spec forbids sensitive data in form-mode elicitation; there is no form path). `startUrlRenewal` serves the page with `h3` on `127.0.0.1`, port 0, path = one-time `randomUUID()` (the only secret in the URL), and sends the URL via URL-mode elicitation (`c8yMcpServer.elicitation(message, url, { key: token })`). The POST handler (urlencoded body only, capped at 1 KiB with `assertBodySize`, 413 above; `formData()` is not used because the size-limited request loses its content type) renews right away, so a wrong code re-renders the form (no wrong-code cap, owner's call). Any `_requestTfaSession` failure reads "The code could not be verified (<msg>)": the platform error and a network failure are both plain `Error`s, told apart only by message text, so the wording stays neutral. It re-reads the keyring before sending the code AND again right before writing, and refuses (409, cancels the renewal) if the entry is gone or user/password changed (only those two fields are compared, so a `creds add` for the same login is overwritten); any other read error is a 500 that leaves the page open. It takes one POST at a time (409 while busy or after the renewal settled) and never STARTS a write after a cancel/timeout (`settled` is checked after the second read, with no await before the write); if one lands during the write, the page says the session was saved but the tool call gave up. A failed keyring write after an accepted code is reported as such. A GET after the renewal settled shows a "finished" notice instead of the form (reachable only on a connection that was already open). Before opening a NEW page, `renewTfaSession` re-reads the keyring and returns early if a renewal already finished. The open page lives in a per-tenant `urlRenewals` map holding the START promise (set synchronously, deleted only if the entry is still its own), NOT in the in-flight promise: a per-request (MRTR) client gets the URL via the input-required signal, the in-flight entry is dropped, and the retry from the top must find the same page instead of starting a second server. The elicitation key is the page token, so a retry whose answer belongs to an already-closed page is prompted again with the new URL instead of replaying a stale accept. The server closes when the renewal settles: success, decline/cancel, or the 5-minute `URL_RENEWAL_TIMEOUT_MS` (the agent-facing texts show the time left, "less than a minute" under 60 s). Only a call whose session has already EXPIRED waits on an accepted page; it re-reads the keyring every `KEYRING_POLL_MS` (5 s, unref'd interval; skipped while the page's own POST is busy, so its write is not mistaken for a renewal elsewhere) and, once it holds a session outside the margin (e.g. `creds add`), cancels the page and returns that session. Whenever the wait ends in a rejection, the keyring is read once more: a usable entry (valid TFA session, or no TFA) is returned instead of the stale snapshot or an error, and a removed entry throws the keyring's "No stored credentials found" error. `silent: true` and `gracefulShutdown: false` are required: srvx would otherwise print to stdout (the stdio transport) and install SIGINT/SIGTERM handlers. **Fallback, no dead end**: once the session has expired, a client without `elicitation.url` (including none at all), or an `elicitation()` that throws anything but the input-required signal, gets a tool error with the session state, "Renewing needs an MCP client with the 2026-07-28 protocol and URL elicitation … Or open <url> within N minutes, enter the code there, and run the tool again", and the `mc8yp creds add` hint; the page stays open so the user can renew from the agent's reply. While the session is only within the refresh margin but still valid, NO renewal failure fails the call (page or keyring read failing before the prompt, decline, client error, credentials changed): the still-valid credentials are returned, and the error comes once the session has actually expired. A client without `elicitation.url` does not even get a page while the session is still valid; the page opens only when its URL has to go into the error. An accepted link does not hold the call either: the still-valid credentials are returned at once, the page stays open, and later calls on that session neither wait nor show the link again (`shown`); they pick up the renewed session from the keyring once the user submits. If the elicitation throws on a still-valid session, the unseen page is closed right away. A decline while the session is still valid is remembered per tenant (`declined`, keyed to that session's `expiresAt`): later calls skip the page and prompt until it expires. A successful renewal clears the entry; a different `expiresAt` (e.g. after `creds add`) simply no longer matches it. When the elicitation threw (rather than the capability missing), the error says the client could not show the link instead of claiming the client lacks the protocol. `isInputRequired` is always rethrown before that catch-all. It is the credential source for `setCliTenantContext` and the `status` refresh; the `codemode` tool calls `ensureCliTenantReady` (tenant-context) before each CLI run, which only touches the keyring near expiry. Concurrent renewals for a tenant share one prompt and one page. **Startup never prompts or warns**: `restoreCliTenantContext` (used by `src/cli/index.ts`) leaves a persisted tenant whose TFA session ran out _pending_ (`getPendingCliTenantUrl`) instead of failing, because no client is connected to ask. The first `codemode` call activates it (`ensureCliTenantReady`: prompt → discovery → publish auth + specs); `set-active-tenant` does the same explicitly. Until then `codemode` fails without running (no discovery-only fallback — the tenant is selected but unusable), and `status` only reports the pending state, never prompts. The three tool handlers involved (`codemode`, `set-active-tenant`, `status`) are `replayable: true` and rethrow `isInputRequired` errors: the elicitation runs before any non-idempotent work, so tmcp's stateless retry-from-the-top is safe. Do not move the renewal into the middle of a codemode run. Use `createCliClient` (Bearer vs Basic) for any CLI-side `@c8y/client` — never build `BasicAuth` from stored creds directly.
- **TFA invariants and accepted trade-offs** (security review of #63, fixes in #64/#65):
  - A renewal can wait on the user, so anything written after it must check the tenant is still active (`_context !== ctx` / `_pendingTenantUrl !== pending` in `ensureCliTenantReady`, `cliCtx?.tenantUrl === tenantUrl` in the status refresh). `set-active-tenant` persists the selection only after activation succeeded.
  - Credential requests (`/tenant/oauth/token`, `/tenant/currentTenant`) use `redirect: 'error'`: fetch re-sends a form body on 307/308 even cross-origin, and that body carries the password. Stored `expiresAt` is validated (future, clamped to one year) — it only schedules renewal; the platform enforces the real expiry.
  - Protocol limitation, not worked around (owner's call): on the stateless 2026-07-28 path tmcp 1.20.1 sends the URL elicitation as an `inputRequests` entry, which needs no `elicitationId`. On the old session path (negotiated 2025-06-18) tmcp sends no `elicitationId`, which the official TS SDK client (1.30.0) rejects (Python unverified); such a client lands in the fallback above. The upstream tmcp fix is tracked separately. mc8yp sends no `notifications/elicitation/complete` and does not need it: the handler awaits the page's result itself.
  - The keyring holds a live OAI-Secure token next to the password, so keyring read access yields a session without the second factor until the token expires. Inherent to caching a session.
  - No prompt cooldown or failed-code cap — owner's call: the human answers the prompt. Do not add one without asking.
  - The page URL is a bearer capability: whoever opens it can submit a code, which goes against the spec's URL-elicitation MUSTs (no pre-authenticated URL; verify the identity of who opens it). Accepted: it is loopback-only, unguessable (`randomUUID`), short-lived (5 min), and still needs a valid TOTP for the account. The fallback error puts the URL into model-visible text. Responses send `cache-control: no-store` and `content-security-policy: frame-ancestors 'none'`.
  - Known quirk: with per-request (MRTR) clients, a second concurrent call sharing an in-flight renewal rethrows the first request's input-required signal and gets a generic tmcp error. Fails safe (the page stays open, the user can still finish there); stateful stdio runs calls sequentially so it cannot happen there.
  - `creds add` warns (does not refuse) on plain `http://` tenant URLs other than localhost.
- The active tenant is persisted **per working directory** (`process.cwd()` of the stdio process) by the `set-active-tenant` MCP tool, one file per directory at `~/.config/mc8yp/active-tenants/<sha256(cwd)>.json` holding `{ cwd, tenantUrl }`. `src/cli/active-tenant.ts` owns read/write. This exists so several agents in different projects never switch each other's tenant; one file per directory (atomic write-then-rename) avoids read-modify-write races between processes. A directory with NO file falls back to the legacy global `~/.config/mc8yp/active-tenant.json` (pre-per-directory versions) so upgrades keep working; that file is read-only now and never written, so it is a frozen default that no session can change. Clearing writes a per-directory null marker, which stops the fallback for that directory only. Two sessions in the SAME directory share the saved selection — intended. Any read error, bad JSON shape, or `cwd` mismatch returns null silently. With no tenant, `codemode` runs in discovery-only mode and live calls throw a descriptive missing-auth error.

### Microservice mode

- Auth is derived from the incoming `Authorization` header.
- `src/utils/auth.ts` parses Basic and Bearer auth.
- `src/ctx/auth.ts` keeps auth request-local so concurrent HTTP requests do not leak credentials.
- Tenant base URL is provided by deployment configuration rather than by end-user input.

## Development

```sh
pnpm install
pnpm lint
pnpm typecheck
pnpm test:run
pnpm build
pnpm package:microservices
```

### Important scripts

```sh
pnpm test:run      # Vitest one-shot test run
pnpm test:bench    # Vitest benchmark run
pnpm lint          # ESLint
pnpm lint:fix      # ESLint autofix
pnpm typecheck     # TypeScript noEmit check
pnpm build         # tsdown build for CLI plus all versioned server outputs
pnpm package:microservices # Docker-based zip packaging for all built server variants
pnpm prerelease    # lint + typecheck + build
```

### Build outputs

- `tsdown.config.ts` builds versioned HTTP server bundles into `.output/<version>/`
- `tsdown.config.ts` builds the CLI bundle into `dist/`
- Both CLI and server bundles use `noExternal: [/^(?!@iso4\/sandbox$|@napi-rs\/)/]` to inline all non-native dependencies. Only `@iso4/sandbox` (per-platform Rust binaries) and `@napi-rs/keyring` (N-API, CLI only) remain external and are the only packages in `dependencies`. Everything else lives in `devDependencies` and is inlined at build time.
- Release zip artifacts are created in the repository root by `pnpm package:microservices`
- `pnpm package:microservices` names artifacts from each build's `artifact` field, for example `mc8yp-core-2026-v2.x.x.zip`.
- `pnpm package:microservices` uses a temporary `.c8y/` staging directory, deletes old root `*.zip` artifacts before creating fresh ones, installs production dependencies inside a Linux Docker build so platform-specific optional native packages resolve correctly, and builds `linux/amd64` images unless `DOCKER_PLATFORM` is set explicitly.

## Code Style And Conventions

- ESM only (`"type": "module"`)
- TypeScript strict mode enabled
- Node.js `>=24.0.0`
- Keep the MCP registration surface in `src/server.ts`, `src/tools/`, and `src/prompts/`
- Keep restriction/allow parsing and query handling logic in `src/utils/restrictions.ts`, and keep rule compilation/matching logic in `src/utils/restriction-matcher.ts`
- Keep sandbox/runtime behavior in `src/codemode/execute.ts` rather than duplicating execution logic in tools
- Prefer mode-aware behavior instead of branching deep in unrelated modules

### Practical editing guidance

- If a change affects tool behavior, inspect both the tool definition and the codemode runtime.
- If a change affects bundled core OpenAPI selection, update the `#core-openapi` plugin in `tsdown.config.ts`, the ambient declarations in `src/openapi-modules.d.ts`, and the source/build matrix in `openapi-builds.json`.
- Do not bundle service specs. A service becomes available by publishing an `openApiSpec` or `exposeMcpServers` in its manifest; discovery, `resolveCapabilities`, `buildNamespaces`, derivation, and the docs index handle it generically.
- If a change affects restrictions or allow rules, verify both policy messaging and live request blocking.
- If a change affects auth, verify the CLI and server paths separately.
- If a change affects public MCP behavior, update `README.md` as well as this file.
- Strongly prefer running ESLint autofix first (`pnpm lint:fix` or targeted `eslint --fix`) to save time. If the linter can fix an issue automatically, that is preferred over manually fixing the same issue by hand. For validation, prefer this exact order: `pnpm test:run` → `pnpm lint:fix` → `pnpm typecheck`.
- Do not introduce tiny one-line helper/utility functions for trivial logic; inline that logic directly where it is used instead.

## Testing

- Tests live in `test/`
- Use `*.test.ts` for tests and `*.bench.ts` for benchmarks
- Prefer adding targeted tests near the affected behavior:
  - restriction/allow parsing or matching changes: `test/restriction-core.test.ts` or `test/restrictions.test.ts`
  - codemode runtime changes (real-sandbox integration): `test/excute.test.ts`
  - operation derivation: `test/derive-operations.test.ts`
  - namespace assembly / describe rendering: `test/describe.test.ts`
  - method search ranking: `test/method-search.test.ts`
  - method naming policy: `test/operation-naming.test.ts`
  - derivation/rendering against the real core spec and the DTM fixture: `test/real-spec.test.ts`
  - docs indexing/search: `test/docs-index.test.ts`
  - external MCP config parsing, namespace assembly, session tool-list cache: `test/external-mcp.test.ts`
  - full middleman flow incl. external servers over real HTTP: `test/e2e-mcp.test.ts`
  - JSON Schema → TS rendering: `test/type-render.test.ts`
  - spec resolution logic: `test/capability-resolution.test.ts`
  - active tenant persistence: `test/active-tenant.test.ts`
  - keyring lookup, TFA login and token storage: `test/credentials.test.ts`
  - TFA session renewal / local page / URL elicitation (incl. a real tmcp 2026-07-28 round trip): `test/tfa-session.test.ts`

Run these before finishing meaningful changes:

1. `pnpm test:run`
2. `pnpm lint:fix`
3. `pnpm typecheck`

## Maintaining Documentation

When making changes to the project:

- **`AGENTS.md`** — Update with repo-specific architecture, workflows, conventions, and implementation notes for coding agents
- **`README.md`** — Update for any user-facing MCP behavior changes, new prompts/tools, changed CLI usage, changed restriction/allow behavior, deployment changes, or credential changes

## Agent Guidelines

When working on this project:

1. Start from the actual controlling surface. For most feature work that is `src/tools/`, `src/prompts/`, `src/codemode/execute.ts`, or restriction/auth utilities.
2. Treat CLI mode and microservice mode as separate execution environments with different auth and tool availability.
3. Run focused tests first when changing a narrow subsystem, then run the full validation set if the change is broader. Use this exact validation order: `pnpm test:run`, then `pnpm lint:fix`, then `pnpm typecheck`.
4. The codemode runtime reads `TenantCapabilities` (`{ core: Spec, specs: Record<string, Spec> }`) from `c8yMcpServer.ctx.custom?.specs`. In server mode it is computed per-request by the H3 handler via `resolveCapabilities(discoveredSpecs, discoveredMcpServers)`. In CLI mode it is set on tenant activation by `setCliTenantContext` and falls back to `getCoreOnlyCapabilities()` (core, no services) before any tenant is active. Service namespaces come from discovery only, so with a tenant active the agent only sees what is reachable on that tenant. In the no-tenant CLI state `codemode` runs discovery-only — live calls throw the missing-auth error and the result marker says `No active tenant — discovery only`. In CLI mode only, every `codemode` result starts with a marker line (`Executed against tenant: <url>` or the no-tenant notice) so the agent can verify which tenant the result reflects. Server mode omits it — the tenant is fixed by deployment/request auth there, so the marker would just be noise. The marker reads from `c8yMcpServer.ctx.custom.auth.tenantUrl` — no extra metadata is threaded.
5. Keep public MCP tool and prompt descriptions aligned with actual runtime behavior.
6. Preserve the current sandbox limits and request boundary logic unless the task explicitly changes them.
7. Record recurring project-specific lessons in the section below when they are likely to prevent future mistakes.
8. Notify the user when `AGENTS.md` or `README.md` has changed so those docs can be reviewed explicitly.
9. When the user asks for branch/commit/PR workflow, use the available MCP/devtools for branch creation, commits, pushes, and PRs. Only fall back to `gh` CLI when those tools are not available. Never assume Claude Code or any other external workflow helper.
10. For branch/commit/PR workflow, branch names should use the same conventional type prefixes as commits and PR titles where appropriate. Prefer prefixes such as `feat/`, `test/`, `chore/`, `fix/`, `docs/`, `refactor/`, `build/`, `types/`, `examples/`, `style/`, `perf/`, and `ci/`. Commit subjects and PR titles must use conventional-commit style and should choose the most appropriate type from this set: `feat`, `perf`, `fix`, `refactor`, `docs`, `build`, `types`, `chore`, `examples`, `test`, `style`, `ci`. The project maps them as follows: `feat` → 🚀 Enhancements (minor), `perf` → 🔥 Performance (patch), `fix` → 🩹 Fixes (patch), `refactor` → 💅 Refactors (patch), `docs` → 📖 Documentation (patch), `build` → 📦 Build (patch), `types` → 🌊 Types (patch), `chore` → 🏡 Chore, `examples` → 🏀 Examples, `test` → ✅ Tests, `style` → 🎨 Styles, `ci` → 🤖 CI.
11. When the user asks for a PR while the current branch already contains related work, assume the PR should be opened from the current branch to `main` unless the user explicitly asks to isolate only a subset of changes or use a different base branch. Do not create a fresh branch off an in-progress feature branch just to hold the latest agent-only changes unless the user asks for that.
12. PRs created for the user must include a body. If the work clearly addresses an existing issue and the issue identifier is known, include it in the PR body using the appropriate GitHub-style reference.

## Project Context & Learnings

This section captures project-specific knowledge, tool quirks, and lessons learned during development. Add recurring patterns here when they are likely to matter again.

### Tools & Dependencies

- `@iso4/sandbox` (>= 0.11.0) is the execution boundary for `codemode`. It spawns a long-lived Rust child process on first use; `disposeSandbox()` shuts it down (called from the `excute.test.ts` `afterAll` hook and via a `process.once('exit')` handler in `execute.ts`). It provides `imports` (source modules + host modules) — the runtime is built on those instead of string preambles, and its `ResourceLimits` include `wallTimeMs` (default 30 s — must be raised explicitly when `cpuTimeMs` exceeds it). 0.3.x narrowed the bridge wire codec to reject unsupported built-ins (`Date`, `Map`, `Set`) loudly instead of silently corrupting them, and fixed `Uint8Array` sandbox→host transfer (see the sandbox surface notes).
- **0.6.0 migration notes.** Three things the release changed that touch this repo: `ERR_CAPACITY` is renamed `ERR_CAPACITY_MEMORY` (mc8yp never matched on it in code — only `openapi.json` prose named it), `SandboxStats` gains `slotLimit` (the currently derived concurrency, surfaced verbatim by `GET /stats`), and `cpuTimeMs` now measures CPU rather than elapsed time, so the 50 s cap in `SANDBOX_LIMITS` no longer fires on time a run spent waiting for a core — reported figures drop on a busy host and stop moving with how many runs share it. `wallTimeMs` (120 s) is what still bounds a starved run. `maxQueuedRuns` also changed default (flat `10_000` instead of `100 × maxConcurrentRuns`), which only matters if this repo ever starts pinning concurrency.
- **0.10.0 migration notes.** `memoryMb` is now ONE cap for the JS heap and buffer memory together (ArrayBuffers and typed arrays, including `resize()` growth, and stream chunks), checked about every 10 ms and at every turn end, so a run can overshoot briefly before it is ended. For mc8yp that means a run holding large `Uint8Array`s (e.g. `sandbox.readFileBuffer` results) hits the 24 MB `SANDBOX_LIMITS.memoryMb` sooner than under 0.9. The heap-named fields were renamed to match: `SandboxStats.idleHeapBytes` → `idleMemoryBytes` (surfaced verbatim by `GET /stats`, so `openapi.json` follows it) and `RunSuccess.heapUsedBytes` → `memoryBytes` (mc8yp reads neither run-result field).
- **0.11.0 migration notes.** On Linux the V8 child now sandboxes itself with Landlock and a seccomp filter and refuses to start on kernels without them (Linux 5.13+); `ISO4_NO_OS_SANDBOX=1` turns the OS sandbox off as an emergency switch. The child no longer inherits the host environment (only `TZ`, `LANG`, `LC_*`, `ISO4_*`, `RUST_BACKTRACE`). Capacity lines now measure the iso4 process only, so `SandboxStats.usageBytes` is gone (`GET /stats` returns the stats verbatim, so `openapi.json` dropped it) and `hostReserveMb` means what the Node process uses; mc8yp sets neither knob. A new `ERR_CAPACITY_CPU` refuses runs when too many wait for a CPU (safe to retry, like `ERR_CAPACITY_MEMORY`). `@iso4/fetch` 0.2 moved to rou3 1.0 (URLPattern-style routes: `*` spans segments, `/a/**/b` enforces the tail, lookaround constraints throw); mc8yp only uses the catch-all `/**`, which still passes every path unchanged — pinned by the `safeFetch catch-all route` tests in `test/excute.test.ts`.
- `@iso4/fetch` provides the hardened `safeFetch`. Its `handler` is invoked directly host-side by `performRequest` (it is no longer installed as a sandbox global); the middleware carries policy enforcement, auth injection, and response unwrapping.
- `minisearch` powers the `docs.search` prose index; it is a devDependency inlined at build time.
- `tsdown` produces separate server and CLI bundles.
- `@napi-rs/keyring` is used for local(cli) credential storage.
- `@clack/prompts` is used for interactive CLI credential entry so password input is masked.
- `@iso4/sandbox` must stay external in server builds. It depends on per-platform Rust binaries (`@iso4/v8-linux-x64-gnu`, etc.) shipped as optional dependencies, and bundling the entry would break the platform binary resolution. The microservice Dockerfile must install production dependencies inside the Linux image so the correct `@iso4/v8-linux-*` binary is fetched.

### Patterns & Conventions

- `codemode` runs a static entry module that imports the `mc8yp:api` host module and the agent's `mc8yp:agent` source module, and reads the default export from sandbox execution.
- `codemode` accepts function-expression style code and normalizes fenced code input before evaluation.
- `#core-openapi` is a virtual module synthesized by a tsdown plugin; consumers must not import the JSON snapshots directly.
- The CLI build inlines all bundled core snapshots; each server build inlines exactly the core version configured for that build.
- Service specs land in the sandbox as one typed namespace per contextPath (bundled and live-discovered alike). Core is the only fixed namespace name (`c8y`).
- `resolveCapabilities` returns a single `{ core, specs }` object. An absent key in `specs` means the spec is unavailable for this tenant; there are no `null` values.
- API discovery lists applications via paginated `GET /application/applications?tenant=<id>&type=MICROSERVICE` (100 per page), NOT `applicationsByTenant`. The unpaginated `applicationsByTenant?pageSize=2000` response included every HOSTED web-app manifest and got cut off by the internal gateway mid-body ("Premature close") on app-heavy tenants, permanently breaking discovery for that tenant. HOSTED/EXTERNAL apps can never contribute specs (spec download goes through `/service/<contextPath>/`, microservices only), so `installedContextPaths` intentionally contains only microservice context paths.
- `@iso4/fetch` is pure JS (`rou3` + `undici`) and is bundled into both CLI and server outputs. Only `@iso4/sandbox` must stay external in all builds.
- `scripts/package-microservices.mjs` intentionally targets `linux/amd64` by default to avoid Apple Silicon release images failing with `exec format error` in Cumulocity.
- `buildNamespaces(resolved, options?)` and `describeTarget(namespaces, methodIndex, target?, options?)` take OPTIONS OBJECTS, not positional policy arguments. Both accumulated per-connection knobs (restrictions, allow rules, `noMcp`, external servers / `sandboxEnabled`, `externalFailures`); adding the next one must not mean a fifth positional parameter.
- Connection-supplied external MCP servers are the only namespace source that is neither bundled nor tenant-discovered. When touching namespace assembly, discovery, or caching, check the External MCP Servers section above — the invariants that break silently are: tenant auth must never reach them, they must not enter the per-tenant method-index cache, and the tenant must win name collisions.
- Restrictions and allow rules are both discoverability metadata and enforcement logic; both layers matter.
- When creating branches for user-requested work, prefer conventional prefixes that match the intended change type, especially `feat/`, `test/`, and `chore/`.
- If the user asks to open a PR from an already-active feature branch, treat that existing branch as the PR head by default and target `main` unless they say otherwise.
- Server-mode auth must stay request-local.
- For deployed microservice mode, prefer POST-only streamable HTTP over long-lived GET/SSE. The optional SSE channel can go inactive behind Cumulocity ingress and break later tool calls even when initialization and tool discovery succeeded.
- The `status` tool is the in-protocol on-demand refresh path for CLI mode. It busts the per-tenant discovery cache via `refreshCapabilities`, re-resolves specs, and patches both `getCliTenantContext().specs` and `c8yMcpServer.ctx.custom.specs` so the very next `codemode` call sees the new surface. There is no rate-limit — a local human-driven session has no runaway-agent risk and a forced refresh after a deploy should always work.
- Server mode has no in-protocol `status` tool yet; only the `POST /refresh-apis` HTTP route exists for ops/CI use. An in-protocol server-side equivalent (with rate-limiting) is planned for a separate PR and will need to re-introduce a tenant-ID stash on `c8yMcpServer.ctx.custom` and a global cooldown timestamp in `src/utils/capability-discovery.ts`.
- mc8yp ships its own `openapi.json` (repo root) describing the non-MCP HTTP surface (`/refresh-apis`, `/resolve-mcp-servers`, `/stats`, `/health`). It is referenced from `cumulocity.json#openApiSpec` and served by the H3 server at `GET /openapi.json` via a `with { type: 'json' }` import in `src/index.ts` so it inlines into every server bundle. When mc8yp is subscribed on a tenant, the standard discovery loop in `src/utils/capability-discovery.ts` picks it up and exposes it to agents as the `mc8yp_server` namespace (contextPath `mc8yp-server`, sanitized). The MCP endpoint at `/mcp` is intentionally NOT documented in this spec — MCP discovery is out-of-band via `tools/list`. Keep `openapi.json` in sync with any change to the HTTP surface, and never list `/mcp` there.
- CLI mode is a single stdio process; there is no IPC channel from a second terminal into the running CLI. Out-of-process triggers (e.g. "refresh from a shell after deploying") are intentionally not supported. Refresh has to flow through the in-protocol `status` tool.

- The namespace/discovery layer: host-side derivation of one typed method per OpenAPI operation (or MCP tool), `search`/`describe` as the discovery SDK, deliberately NO escape hatch — namespaces are the complete surface. Design choices to know: namespace-level describe lists methods one line each and never renders types (core is too big for full type dumps — see the three describe altitudes above), output types are derived from response schemas, and prose docs get their own MiniSearch-backed `docs` global because name-oriented method search scores long prose poorly.
- Caches in the codemode layer (`deriveOperations` WeakMap, `getDocsIndex` WeakMap) are keyed by spec/resolved-specs object identity and MUST stay policy-independent — restrictions differ per connection in server mode. Apply policy at assembly/query time (`buildNamespaces` filter, `isHidden` predicate), never inside the cached artifact.
- `codemode.search` is MiniSearch-backed (same engine as docs), replacing the hand-tuned CF token scorer: fuzzy matching absorbs singular/plural drift and OR-combination keeps recall when a query word has no counterpart in the spec vocabulary ("list assets" still ranks `getAssets`). It accepts `string | string[]` — the calling agent is the semantic layer and passes phrasing variants in one call. The index is policy-independent and cached per tenant (same WeakMap pattern as docs/derivation); the connection's policy filters hits at query time via a visible-targets predicate. Search RESULTS are deliberately never cached: they are policy-dependent, the query keyspace is unbounded, and a query over ~300 entries costs well under a millisecond. Host main-thread impact is negligible (agent code runs in the separate Rust sandbox process); if a tenant ever surfaces thousands of operations, moving index+query into a worker_thread is a clean follow-up.
- The whole cache chain hangs on object identity: per-tenant discovery cache (30-min TTL in `capability-discovery.ts`) → memoized `resolveCapabilities` (WeakMap on the (discoveredSpecs, discoveredMcpServers) pair, so the server's per-request call returns the same `TenantCapabilities` for a tenant until refresh) → `deriveOperations`/`getDocsIndex` keyed on those stable objects. A discovery refresh mints new objects, everything downstream repopulates lazily, and old entries are GC'd. Do NOT "clean up" the `resolveCapabilities` memoization — removing it silently turns the docs index into a per-request rebuild.

### Common Mistakes To Avoid

- Do not assume the runtime specs are dereferenced — `preprocessOpenApi` runs with `dereference: false` at both call sites (tsdown plugin and live discovery). Parameter entries, requestBody, and response objects may still be structural `$ref`s into `components`, Cumulocity content is keyed by vendor media types (`application/vnd.com.nsn.cumulocity.*+json`, so match any `json`-bearing media type, never just `application/json`), and `{id}` path parameters are declared at the **path-item** level, not on the operation. `derive-operations.ts` handles all three (`derefObject`, `jsonContentSchema`, path-item parameter merge); any new spec-reading code must too. `test/real-spec.test.ts` exists precisely because synthetic fixtures cannot catch this class of bug.
- Do not assume tests live in `tests/`; this repository uses `test/`.
- Do not add tenant URL handling to server mode user flows; deployed mode derives tenant context from the environment and request auth.
- Do not bypass `src/codemode/execute.ts` when changing execution behavior; that file is the main runtime boundary.
- Do not statically import `src/utils/credentials.ts` (or anything that imports it) from code the server reaches — `src/tools/`, `src/cli/tenant-context.ts`, `src/cli/tfa-session.ts`. It pulls `@napi-rs/keyring`, a native CLI-only module, into every server bundle (regression in v2.8.3). Shared code gets credential helpers as globals installed in the CLI `setup` (`globalThis._getCredentialsByTenantUrl`, `_requestTfaSession`, …, typed in `src/global.d.ts`); `import type` is fine. Verify with `grep -c @napi-rs/keyring .output/*/server.mjs` after `pnpm build` — it must be 0.
- Do not rebundle `@iso4/sandbox` into any build. It resolves per-platform Rust binaries at runtime and cannot be statically inlined. `@iso4/fetch` is already bundled and does not need special treatment.
- Do not pass an account/tenant URL as the second argument of `@napi-rs/keyring`'s `findCredentialsAsync` — that parameter filters by keyring _target_, not account. Entries are stored with the default target, so on macOS the filter is ignored and every entry for the service is returned (issue #42: `[0]` silently resolved to the wrong tenant's credentials), while libsecret/WSL2 backends can return empty. Always list all entries for the service and match by cleaned account (`cleanTenantUrl(entry.account)`), the way `getCredentialsByTenantUrl` and `deleteStoredC8yAuth` do.
