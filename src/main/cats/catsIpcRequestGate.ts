// B-IPC-GATE (Wave 7A): explicit allowlist gate for the renderer `cats:request` IPC bridge.
//
// Threat model: the renderer (or anything able to post on the `cats:request` channel)
// supplies `{ method, path, body }`; `CatsSidecarManager.request` attaches the owner
// Bearer/CSRF session and forwards the request to the sidecar. Without this gate any
// renderer-supplied request could reach any sidecar route with owner authority.
//
// This module is deliberately pure (no electron / fs / network / process state) so it
// can be exercised in plain Node tests and has no side effects. It NEVER throws and
// NEVER mutates the request object; allowed requests are returned verbatim so the
// caller passes the original object to `catsSidecar.request(req)`.
//
// Decision rules:
//   1. `req` must be a non-null, non-array object. Missing `method` defaults to GET;
//      any other non-string or non-whitelisted method is rejected (400).
//   2. `path` must be a relative string starting with `/api/`:
//      - no absolute URL / scheme, no protocol-relative `//`, no backslash;
//      - no NUL / control chars / whitespace, no raw fragment `#`;
//      - no `//` inside the pathname, no `.` or `..` segments;
//      - each percent-encoded pathname segment is decoded once; decoded `/` `\` `%`
//        control chars or whole-segment `.`/`..` are rejected (`%2e%2e`, `%2f`, `%5c`,
//        `%25` double-encoding, `%00`). Encoded spaces/CJK/`#` inside an id are valid.
//      The query string (after the first `?`) is validated only for the raw
//      characters above and never participates in whitelist matching.
//   3. `method + pathname` must match one of the audited renderer routes below.
//      Dynamic `:param` ids are single-segment wildcards. The renderer wraps every
//      dynamic id with `encodeURIComponent`, so ids may legitimately arrive as
//      `%20` / CJK / `%23` etc. (e.g. `cat%20%E7%8C%AB%231`). Each dynamic segment
//      is decoded exactly once with `decodeURIComponent` and validated on the decoded
//      value: non-empty, not `.`/`..`, no `/`, `\`, `%`, control chars; malformed
//      percent-encoding is rejected. Decoded `%23`/`%3F`/`%20`/CJK are data and are
//      allowed (raw `?` splits the query and raw `#` is rejected globally). Literal
//      segments are compared raw and are never decoded for matching, so an encoded
//      literal (`/api/%63ats/models`) cannot impersonate a literal route. A safety
//      pre-pass rejects unsafe percent-decoded segments anywhere in the pathname
//      (`%2e%2e`, `%2f`, `%5c`, `%00`, double encoding, decode failures) as 400.
//   4. Everything not listed is denied by default (403), before the sidecar is touched.

export type CatsIpcGateMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'

export type CatsIpcGateErrorCode = 'IPC_REQUEST_INVALID' | 'IPC_ROUTE_NOT_ALLOWED'

export type CatsIpcGateReason =
  | 'request_not_object'
  | 'method_invalid'
  | 'path_missing'
  | 'path_not_string'
  | 'path_empty'
  | 'path_too_long'
  | 'path_contains_backslash'
  | 'path_contains_control_char'
  | 'path_contains_fragment'
  | 'path_protocol_relative'
  | 'path_absolute_url'
  | 'path_not_api'
  | 'path_double_slash'
  | 'path_dot_segment'
  | 'path_encoded_traversal'
  | 'method_not_allowed_for_route'
  | 'route_not_allowed'
  | 'evaluation_failed'

export interface CatsIpcGateRule {
  readonly method: CatsIpcGateMethod
  readonly pattern: string
}

export interface CatsIpcGateAllow {
  readonly allowed: true
  readonly ok: true
  readonly method: CatsIpcGateMethod
  /** Original path string, verbatim (query string preserved). */
  readonly path: string
  /** Path without the query string, used for whitelist matching. */
  readonly pathname: string
  /** Matched rule, e.g. `PATCH /api/cats/:catId/automations/:automationId`. */
  readonly rule: string
}

export interface CatsIpcGateReject {
  readonly allowed: false
  readonly ok: false
  readonly status: 400 | 403
  readonly code: CatsIpcGateErrorCode
  readonly reason: CatsIpcGateReason
  /** Static, request-independent message (never echoes path/method/body/headers). */
  readonly message: string
}

export type CatsIpcGateDecision = CatsIpcGateAllow | CatsIpcGateReject

/** Compatible with `CatsBridgeResponse` / `CatsHostPassthroughEnvelope` failure shape. */
export interface CatsIpcGateRejectionEnvelope {
  ok: false
  status: number
  error: {
    code: CatsIpcGateErrorCode
    message: string
  }
}

const ALLOWED_METHODS: ReadonlySet<string> = new Set(['GET', 'POST', 'PATCH', 'PUT', 'DELETE'])

// Mirrors CatsSidecarManager.isValidCatsPath's 2048-char ceiling.
const MAX_PATH_LENGTH = 2048

// Control characters (including NUL) plus any whitespace (raw ASCII space, tab, CR/LF,
// NBSP, BOM, ...). Renderer-built URLs always percent-encode whitespace.
const CONTROL_OR_SPACE_PATTERN = /[\u0000-\u001f\u007f\s]/

// RFC 3986 scheme prefix: anything looking like `http:`, `file:`, `javascript:`...
const ABSOLUTE_URL_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*:/

// Dangerous decoded content inside ONE percent-encoded pathname segment. Each
// percent-containing segment is decoded exactly once and rejected if decoding fails
// or yields a separator, `%` (double encoding), control character, or a `.`/`..`
// segment. Space, CJK, `#` (`%23`), `?` (`%3F`) and RFC 3986 sub-delims are valid id
// data once percent-encoded on the wire.
const UNSAFE_DECODED_PARAM_PATTERN = /[\u0000-\u001f\u007f-\u009f/\\%]/

// The `GET|PATCH|DELETE /api/cats/:catId` rules must not accidentally shadow a
// single-segment sidecar collection route that is NOT part of the renderer request
// audit (default deny). These names are reserved/collection literals in the sidecar
// (routes_cats.py RESERVED_CAT_IDS + single-segment routes in routes_cats.py /
// routes_runtime.py); the explicitly whitelisted literals (models/usage/memory/groups)
// still match through their own literal rules. A cat id can never be one of these.
const RESERVED_COLLECTION_SEGMENTS: ReadonlySet<string> = new Set([
  'health',
  'backup',
  'cats',
  'models',
  'usage',
  'memory',
  'groups',
  'outbox',
  'events',
  'items',
])

/**
 * Audited renderer route table (method + pathname shape).
 *
 * Source of truth for the audit: every bridge `request()` call in
 * `src/renderer/src/services/catsApi.ts` (including legacy handoff shell, the
 * `fetchCatAutomationsPayload` helper, the `chat/messages` / `activity` / `files`
 * builders and `fetchAuthorizedAttachmentBlobUrl` whose path comes from the sidecar's
 * `attachment_preview_url`). `src/renderer/src` has no other `bridge.request` /
 * `cats.request` / `window.electronAPI.cats.request` caller.
 *
 * `:param` = exactly one non-empty decoded segment (see decodeSafeParamSegment).
 * Order is irrelevant; no pattern contains a regex metacharacter.
 */
export const CATS_IPC_REQUEST_RULES: readonly CatsIpcGateRule[] = Object.freeze([
  // -- collection / catalog / status-ish reads (catsApi.ts) --------------------
  { method: 'GET', pattern: '/api/cats/models' },
  { method: 'GET', pattern: '/api/cats' },
  { method: 'POST', pattern: '/api/cats' },
  { method: 'GET', pattern: '/api/cats/usage' },
  { method: 'GET', pattern: '/api/cats/tools/catalog' },
  { method: 'GET', pattern: '/api/cats/memory' },
  { method: 'POST', pattern: '/api/cats/memory/soul' },

  // -- legacy handoff items shell (deprecated P2-D, still callable) -----------
  { method: 'GET', pattern: '/api/cats/handoff/items' },
  { method: 'POST', pattern: '/api/cats/handoff/items' },
  { method: 'POST', pattern: '/api/cats/handoff/items/:itemUid/complete' },
  { method: 'POST', pattern: '/api/cats/handoff/items/:itemUid/cancel' },

  // -- groups / mentions / dispatch -------------------------------------------
  { method: 'GET', pattern: '/api/cats/groups' },
  { method: 'POST', pattern: '/api/cats/groups' },
  { method: 'GET', pattern: '/api/cats/groups/:groupId' },
  { method: 'POST', pattern: '/api/cats/groups/:groupId/archive' },
  { method: 'POST', pattern: '/api/cats/groups/:groupId/members' },
  { method: 'DELETE', pattern: '/api/cats/groups/:groupId/members/:catId' },
  { method: 'POST', pattern: '/api/cats/groups/:groupId/messages' },

  // -- per-cat CRUD & lifecycle ------------------------------------------------
  { method: 'GET', pattern: '/api/cats/:catId' },
  { method: 'PATCH', pattern: '/api/cats/:catId' },
  { method: 'DELETE', pattern: '/api/cats/:catId' },
  { method: 'POST', pattern: '/api/cats/:catId/pause' },
  { method: 'POST', pattern: '/api/cats/:catId/resume' },

  // -- chat / runs / forget ----------------------------------------------------
  { method: 'GET', pattern: '/api/cats/:catId/chat/messages' },
  { method: 'GET', pattern: '/api/cats/:catId/chat/generations' },
  { method: 'GET', pattern: '/api/cats/:catId/host-traces' },
  { method: 'POST', pattern: '/api/cats/:catId/chat' },
  { method: 'POST', pattern: '/api/cats/:catId/runs/:runId/cancel' },
  { method: 'POST', pattern: '/api/cats/:catId/forget' },

  // -- workspaces / worktrees --------------------------------------------------
  { method: 'GET', pattern: '/api/cats/:catId/workspaces' },
  { method: 'POST', pattern: '/api/cats/:catId/workspaces' },
  { method: 'DELETE', pattern: '/api/cats/:catId/workspaces/:bindingId' },
  { method: 'GET', pattern: '/api/cats/:catId/worktrees/:worktreeId/diff' },
  { method: 'POST', pattern: '/api/cats/:catId/worktrees/:worktreeId/discard' },

  // -- tool policy / MCP -------------------------------------------------------
  { method: 'GET', pattern: '/api/cats/:catId/tool-policy' },
  { method: 'PUT', pattern: '/api/cats/:catId/tool-policy' },
  { method: 'POST', pattern: '/api/cats/:catId/tools/mcp-call' },

  // -- connectors (incl. Feishu QR login) --------------------------------------
  { method: 'GET', pattern: '/api/cats/:catId/connectors' },
  { method: 'POST', pattern: '/api/cats/:catId/connectors' },
  { method: 'PATCH', pattern: '/api/cats/:catId/connectors/:connectorId' },
  { method: 'DELETE', pattern: '/api/cats/:catId/connectors/:connectorId' },
  { method: 'POST', pattern: '/api/cats/:catId/connectors/:connectorId/test' },
  { method: 'GET', pattern: '/api/cats/:catId/connectors/:connectorId/members' },
  { method: 'POST', pattern: '/api/cats/:catId/connectors/feishu/qr/start' },
  { method: 'POST', pattern: '/api/cats/:catId/connectors/feishu/qr/poll' },
  { method: 'POST', pattern: '/api/cats/:catId/connectors/feishu/qr/cancel' },

  // -- automations -------------------------------------------------------------
  { method: 'GET', pattern: '/api/cats/:catId/automations' },
  { method: 'POST', pattern: '/api/cats/:catId/automations' },
  { method: 'PATCH', pattern: '/api/cats/:catId/automations/:automationId' },
  { method: 'DELETE', pattern: '/api/cats/:catId/automations/:automationId' },
  { method: 'POST', pattern: '/api/cats/:catId/automations/:automationId/run' },

  // -- memory / look-around / PR watch -----------------------------------------
  { method: 'GET', pattern: '/api/cats/:catId/memory/history' },
  { method: 'POST', pattern: '/api/cats/:catId/memory/undo' },
  { method: 'POST', pattern: '/api/cats/:catId/look-around' },
  { method: 'POST', pattern: '/api/cats/:catId/pr-watch' },

  // -- dispatch ----------------------------------------------------------------
  { method: 'GET', pattern: '/api/cats/:catId/dispatches' },
  { method: 'POST', pattern: '/api/cats/:catId/dispatch' },

  // -- files / activity / attachment preview download --------------------------
  { method: 'GET', pattern: '/api/cats/:catId/files' },
  { method: 'GET', pattern: '/api/cats/:catId/files/read' },
  { method: 'GET', pattern: '/api/cats/:catId/activity' },
  { method: 'GET', pattern: '/api/cats/:catId/attachments/:attachmentId/content' },
])

interface CompiledRule extends CatsIpcGateRule {
  readonly segments: readonly string[]
}

const COMPILED_RULES: readonly CompiledRule[] = Object.freeze(
  CATS_IPC_REQUEST_RULES.map(rule => Object.freeze({ ...rule, segments: Object.freeze(rule.pattern.split('/')) }))
)

function reject(
  status: 400 | 403,
  code: CatsIpcGateErrorCode,
  reason: CatsIpcGateReason,
  message: string
): CatsIpcGateReject {
  return Object.freeze({ allowed: false as const, ok: false as const, status, code, reason, message })
}

function invalid(reason: CatsIpcGateReason, message: string): CatsIpcGateReject {
  return reject(400, 'IPC_REQUEST_INVALID', reason, message)
}

function forbidden(reason: CatsIpcGateReason, message: string): CatsIpcGateReject {
  return reject(403, 'IPC_ROUTE_NOT_ALLOWED', reason, message)
}

function isUnsafeEncodedPathSegment(segment: string): boolean {
  if (!segment.includes('%')) return false
  let decoded: string
  try {
    decoded = decodeURIComponent(segment)
  } catch {
    return true
  }
  if (decoded.length === 0 || decoded === '.' || decoded === '..') return true
  return UNSAFE_DECODED_PARAM_PATTERN.test(decoded)
}

function decodeSafeParamSegment(raw: string): string | null {
  if (raw.length === 0) return null
  let decoded: string
  try {
    decoded = decodeURIComponent(raw)
  } catch {
    return null
  }
  if (decoded.length === 0 || decoded === '.' || decoded === '..') return null
  if (UNSAFE_DECODED_PARAM_PATTERN.test(decoded)) return null
  return decoded
}

function matchesRule(pathSegments: readonly string[], rule: CompiledRule): boolean {
  if (rule.segments.length !== pathSegments.length) return false
  for (let i = 0; i < rule.segments.length; i += 1) {
    const expected = rule.segments[i]
    const actual = pathSegments[i]
    if (expected.startsWith(':')) {
      const decoded = decodeSafeParamSegment(actual)
      if (decoded === null) return false
      // `/api/cats/<segment>` wildcard: never let it swallow a reserved sidecar
      // collection name that has no explicit whitelist entry (check the decoded
      // value so `%6dodels` cannot smuggle a reserved literal past this guard).
      if (i === 3 && rule.segments.length === 4 && rule.pattern === '/api/cats/:catId' && RESERVED_COLLECTION_SEGMENTS.has(decoded)) {
        return false
      }
    } else if (actual !== expected) {
      return false
    }
  }
  return true
}

/**
 * Evaluate a renderer `cats:request` payload against the gateway policy.
 * Pure, total (never throws), side-effect free. Does NOT mutate `req`.
 */
export function evaluateCatsIpcRequest(req: unknown): CatsIpcGateDecision {
  try {
    if (typeof req !== 'object' || req === null || Array.isArray(req)) {
      return invalid('request_not_object', 'Cats IPC request must be a plain object')
    }

    const record = req as { method?: unknown; path?: unknown }

    // ---- method -------------------------------------------------------------
    const rawMethod = record.method
    let method: CatsIpcGateMethod
    if (rawMethod === undefined) {
      method = 'GET'
    } else if (typeof rawMethod === 'string') {
      const normalized = rawMethod.toUpperCase()
      if (!ALLOWED_METHODS.has(normalized)) {
        return invalid('method_invalid', 'Cats IPC request method is not allowed')
      }
      method = normalized as CatsIpcGateMethod
    } else {
      return invalid('method_invalid', 'Cats IPC request method is not allowed')
    }

    // ---- path syntax (raw string, before any splitting) ----------------------
    const rawPath = record.path
    if (rawPath === undefined || rawPath === null) {
      return invalid('path_missing', 'Cats IPC request path is required')
    }
    if (typeof rawPath !== 'string') {
      return invalid('path_not_string', 'Cats IPC request path must be a string')
    }
    if (rawPath.length === 0) {
      return invalid('path_empty', 'Cats IPC request path must not be empty')
    }
    if (rawPath.length > MAX_PATH_LENGTH) {
      return invalid('path_too_long', 'Cats IPC request path is too long')
    }
    if (rawPath.includes('\\')) {
      return invalid('path_contains_backslash', 'Cats IPC request path must not contain backslashes')
    }
    if (CONTROL_OR_SPACE_PATTERN.test(rawPath)) {
      return invalid('path_contains_control_char', 'Cats IPC request path contains control or whitespace characters')
    }
    if (rawPath.includes('#')) {
      return invalid('path_contains_fragment', 'Cats IPC request path must not contain a fragment')
    }
    if (rawPath.startsWith('//')) {
      return invalid('path_protocol_relative', 'Cats IPC request path must be a relative /api/ path')
    }
    if (ABSOLUTE_URL_PATTERN.test(rawPath)) {
      return invalid('path_absolute_url', 'Cats IPC request path must not be an absolute URL')
    }
    if (!rawPath.startsWith('/api/')) {
      return invalid('path_not_api', 'Cats IPC request path must be a relative /api/ path')
    }

    const queryIndex = rawPath.indexOf('?')
    const pathname = queryIndex === -1 ? rawPath : rawPath.slice(0, queryIndex)

    // ---- pathname hardening ---------------------------------------------------
    if (pathname.includes('//')) {
      return invalid('path_double_slash', 'Cats IPC request path must not contain empty segments')
    }
    if (pathname.split('/').some(segment => segment === '.' || segment === '..')) {
      return invalid('path_dot_segment', 'Cats IPC request path must not contain dot segments')
    }
    if (pathname.split('/').some(isUnsafeEncodedPathSegment)) {
      return invalid('path_encoded_traversal', 'Cats IPC request path contains encoded traversal or separators')
    }

    // ---- method + pathname allowlist -----------------------------------------
    const pathSegments = pathname.split('/')
    let pathMatchedOtherMethod = false
    for (const rule of COMPILED_RULES) {
      if (!matchesRule(pathSegments, rule)) continue
      if (rule.method === method) {
        return Object.freeze({
          allowed: true as const,
          ok: true as const,
          method,
          path: rawPath,
          pathname,
          rule: `${rule.method} ${rule.pattern}`,
        })
      }
      pathMatchedOtherMethod = true
    }

    if (pathMatchedOtherMethod) {
      return forbidden('method_not_allowed_for_route', 'Cats IPC route is not allowed for this method')
    }
    return forbidden('route_not_allowed', 'Cats IPC route is not allowed')
  } catch {
    // Hostile getters / proxies / unforeseen runtime errors fail closed, never throw.
    return invalid('evaluation_failed', 'Cats IPC request could not be evaluated')
  }
}

/** Build the `CatsBridgeResponse`-compatible rejection envelope for the IPC handler. */
export function createCatsIpcGateRejection(decision: CatsIpcGateReject): CatsIpcGateRejectionEnvelope {
  return {
    ok: false,
    status: decision.status,
    error: {
      code: decision.code,
      message: decision.message,
    },
  }
}