import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  CATS_IPC_REQUEST_RULES,
  createCatsIpcGateRejection,
  evaluateCatsIpcRequest,
  type CatsIpcGateMethod,
  type CatsIpcGateReject,
} from '../../src/main/cats/catsIpcRequestGate'

const repoRoot = fileURLToPath(new URL('../../', import.meta.url))
const readRepo = (rel: string): string => readFileSync(path.join(repoRoot, rel), 'utf8')

const normalizeShape = (pattern: string): string => pattern.replace(/:[A-Za-z][A-Za-z0-9]*/g, ':id')

interface AllowedCase {
  name: string
  req: Record<string, unknown>
  rule: string
}

// ---------------------------------------------------------------------------
// 1. Audit-derived allow table: every renderer bridge.request() call family in
//    src/renderer/src/services/catsApi.ts (only renderer caller of cats:request).
// ---------------------------------------------------------------------------
const ALLOWED_CASES: AllowedCase[] = [
  // models / catalog / status-ish reads
  { name: 'getModels', req: { path: '/api/cats/models' }, rule: 'GET /api/cats/models' },
  { name: 'getModels explicit GET', req: { method: 'GET', path: '/api/cats/models' }, rule: 'GET /api/cats/models' },
  { name: 'listCats', req: { method: 'GET', path: '/api/cats' }, rule: 'GET /api/cats' },
  { name: 'createCat', req: { method: 'POST', path: '/api/cats', body: { cat_id: 'cat-alpha' } }, rule: 'POST /api/cats' },
  { name: 'getProviderUsage', req: { method: 'GET', path: '/api/cats/usage' }, rule: 'GET /api/cats/usage' },
  { name: 'getToolsCatalog', req: { method: 'GET', path: '/api/cats/tools/catalog' }, rule: 'GET /api/cats/tools/catalog' },
  { name: 'getCatsMemory', req: { method: 'GET', path: '/api/cats/memory' }, rule: 'GET /api/cats/memory' },
  { name: 'writeSoul', req: { method: 'POST', path: '/api/cats/memory/soul', body: { text: 'soul' } }, rule: 'POST /api/cats/memory/soul' },

  // legacy handoff items shell (deprecated but still in renderer)
  { name: 'listHandoffItems', req: { method: 'GET', path: '/api/cats/handoff/items' }, rule: 'GET /api/cats/handoff/items' },
  { name: 'createHandoffItem', req: { method: 'POST', path: '/api/cats/handoff/items', body: {} }, rule: 'POST /api/cats/handoff/items' },
  { name: 'completeHandoffItem (dynamic itemUid)', req: { method: 'POST', path: '/api/cats/handoff/items/item_1a2b3c/complete', body: {} }, rule: 'POST /api/cats/handoff/items/:itemUid/complete' },
  { name: 'cancelHandoffItem (dynamic itemUid)', req: { method: 'POST', path: '/api/cats/handoff/items/item_1a2b3c/cancel', body: {} }, rule: 'POST /api/cats/handoff/items/:itemUid/cancel' },

  // groups / mentions / dispatch
  { name: 'listGroups (no state)', req: { method: 'GET', path: '/api/cats/groups' }, rule: 'GET /api/cats/groups' },
  { name: 'listGroups (?state=)', req: { method: 'GET', path: '/api/cats/groups?state=active' }, rule: 'GET /api/cats/groups' },
  { name: 'createGroup', req: { method: 'POST', path: '/api/cats/groups', body: {} }, rule: 'POST /api/cats/groups' },
  { name: 'getGroupDetail (dynamic groupId)', req: { method: 'GET', path: '/api/cats/groups/grp_abc123' }, rule: 'GET /api/cats/groups/:groupId' },
  { name: 'archiveGroup', req: { method: 'POST', path: '/api/cats/groups/grp_abc123/archive', body: {} }, rule: 'POST /api/cats/groups/:groupId/archive' },
  { name: 'addGroupMember', req: { method: 'POST', path: '/api/cats/groups/grp_abc123/members', body: {} }, rule: 'POST /api/cats/groups/:groupId/members' },
  { name: 'removeGroupMember (two dynamic ids)', req: { method: 'DELETE', path: '/api/cats/groups/grp_abc123/members/cat-alpha' }, rule: 'DELETE /api/cats/groups/:groupId/members/:catId' },
  { name: 'postGroupMessage', req: { method: 'POST', path: '/api/cats/groups/grp_abc123/messages', body: {} }, rule: 'POST /api/cats/groups/:groupId/messages' },

  // per-cat CRUD & lifecycle
  { name: 'getCat (dynamic catId)', req: { method: 'GET', path: '/api/cats/cat-alpha' }, rule: 'GET /api/cats/:catId' },
  { name: 'updateCatConfig', req: { method: 'PATCH', path: '/api/cats/cat-alpha', body: {}, headers: { 'If-Match': '3' } }, rule: 'PATCH /api/cats/:catId' },
  { name: 'deleteCat', req: { method: 'DELETE', path: '/api/cats/cat-alpha' }, rule: 'DELETE /api/cats/:catId' },
  { name: 'pauseCat', req: { method: 'POST', path: '/api/cats/cat-alpha/pause', body: {} }, rule: 'POST /api/cats/:catId/pause' },
  { name: 'resumeCat', req: { method: 'POST', path: '/api/cats/cat-alpha/resume', body: {} }, rule: 'POST /api/cats/:catId/resume' },

  // chat / runs / forget
  { name: 'getChatMessages', req: { method: 'GET', path: '/api/cats/cat-alpha/chat/messages' }, rule: 'GET /api/cats/:catId/chat/messages' },
  { name: 'getChatMessages (?generation=)', req: { method: 'GET', path: '/api/cats/cat-alpha/chat/messages?generation=2' }, rule: 'GET /api/cats/:catId/chat/messages' },
  { name: 'getChatGenerations', req: { method: 'GET', path: '/api/cats/cat-alpha/chat/generations' }, rule: 'GET /api/cats/:catId/chat/generations' },
  { name: 'getHostTraces', req: { method: 'GET', path: '/api/cats/cat-alpha/host-traces' }, rule: 'GET /api/cats/:catId/host-traces' },
  { name: 'sendChatMessage', req: { method: 'POST', path: '/api/cats/cat-alpha/chat', body: {} }, rule: 'POST /api/cats/:catId/chat' },
  { name: 'cancelRun (dynamic runId)', req: { method: 'POST', path: '/api/cats/cat-alpha/runs/run_42/cancel', body: {} }, rule: 'POST /api/cats/:catId/runs/:runId/cancel' },
  { name: 'forgetCat', req: { method: 'POST', path: '/api/cats/cat-alpha/forget', body: {} }, rule: 'POST /api/cats/:catId/forget' },

  // workspaces / worktrees
  { name: 'listWorkspaceBindings', req: { method: 'GET', path: '/api/cats/cat-alpha/workspaces' }, rule: 'GET /api/cats/:catId/workspaces' },
  { name: 'createWorkspaceBinding', req: { method: 'POST', path: '/api/cats/cat-alpha/workspaces', body: {} }, rule: 'POST /api/cats/:catId/workspaces' },
  { name: 'deleteWorkspaceBinding (dynamic bindingId)', req: { method: 'DELETE', path: '/api/cats/cat-alpha/workspaces/wb_9f8e' }, rule: 'DELETE /api/cats/:catId/workspaces/:bindingId' },
  { name: 'getWorktreeDiff (dynamic worktreeId)', req: { method: 'GET', path: '/api/cats/cat-alpha/worktrees/wt_77/diff' }, rule: 'GET /api/cats/:catId/worktrees/:worktreeId/diff' },
  { name: 'discardWorktree (dynamic worktreeId)', req: { method: 'POST', path: '/api/cats/cat-alpha/worktrees/wt_77/discard', body: {} }, rule: 'POST /api/cats/:catId/worktrees/:worktreeId/discard' },

  // tool policy / MCP
  { name: 'getCatToolPolicy', req: { method: 'GET', path: '/api/cats/cat-alpha/tool-policy' }, rule: 'GET /api/cats/:catId/tool-policy' },
  { name: 'updateCatToolPolicy', req: { method: 'PUT', path: '/api/cats/cat-alpha/tool-policy', body: {}, headers: { 'If-Match': '"2"' } }, rule: 'PUT /api/cats/:catId/tool-policy' },
  { name: 'invokeReadOnlyMcpTool', req: { method: 'POST', path: '/api/cats/cat-alpha/tools/mcp-call', body: {} }, rule: 'POST /api/cats/:catId/tools/mcp-call' },

  // connectors
  { name: 'listCatConnectors', req: { method: 'GET', path: '/api/cats/cat-alpha/connectors' }, rule: 'GET /api/cats/:catId/connectors' },
  { name: 'upsertCatConnector', req: { method: 'POST', path: '/api/cats/cat-alpha/connectors', body: {} }, rule: 'POST /api/cats/:catId/connectors' },
  { name: 'deleteCatConnector (dynamic connectorId)', req: { method: 'DELETE', path: '/api/cats/cat-alpha/connectors/conn_feishu_1' }, rule: 'DELETE /api/cats/:catId/connectors/:connectorId' },
  { name: 'testCatConnector', req: { method: 'POST', path: '/api/cats/cat-alpha/connectors/conn_feishu_1/test', body: {} }, rule: 'POST /api/cats/:catId/connectors/:connectorId/test' },
  { name: 'patchCatConnector', req: { method: 'PATCH', path: '/api/cats/cat-alpha/connectors/conn_feishu_1', body: {} }, rule: 'PATCH /api/cats/:catId/connectors/:connectorId' },
  { name: 'getCatConnectorMembers', req: { method: 'GET', path: '/api/cats/cat-alpha/connectors/conn_feishu_1/members' }, rule: 'GET /api/cats/:catId/connectors/:connectorId/members' },
  { name: 'startCatFeishuQr', req: { method: 'POST', path: '/api/cats/cat-alpha/connectors/feishu/qr/start', body: {} }, rule: 'POST /api/cats/:catId/connectors/feishu/qr/start' },
  { name: 'pollCatFeishuQr', req: { method: 'POST', path: '/api/cats/cat-alpha/connectors/feishu/qr/poll', body: {} }, rule: 'POST /api/cats/:catId/connectors/feishu/qr/poll' },
  { name: 'cancelCatFeishuQr', req: { method: 'POST', path: '/api/cats/cat-alpha/connectors/feishu/qr/cancel', body: {} }, rule: 'POST /api/cats/:catId/connectors/feishu/qr/cancel' },

  // automations
  { name: 'listCatAutomations (fetchCatAutomationsPayload)', req: { method: 'GET', path: '/api/cats/cat-alpha/automations' }, rule: 'GET /api/cats/:catId/automations' },
  { name: 'createCatAutomation', req: { method: 'POST', path: '/api/cats/cat-alpha/automations', body: {} }, rule: 'POST /api/cats/:catId/automations' },
  { name: 'updateCatAutomation (dynamic automationId)', req: { method: 'PATCH', path: '/api/cats/cat-alpha/automations/auto_7', body: {} }, rule: 'PATCH /api/cats/:catId/automations/:automationId' },
  { name: 'deleteCatAutomation', req: { method: 'DELETE', path: '/api/cats/cat-alpha/automations/auto_7' }, rule: 'DELETE /api/cats/:catId/automations/:automationId' },
  { name: 'runCatAutomation', req: { method: 'POST', path: '/api/cats/cat-alpha/automations/auto_7/run', body: {} }, rule: 'POST /api/cats/:catId/automations/:automationId/run' },

  // memory / look-around / pr-watch
  { name: 'listCatMemoryHistory (?limit=)', req: { method: 'GET', path: '/api/cats/cat-alpha/memory/history?limit=20' }, rule: 'GET /api/cats/:catId/memory/history' },
  { name: 'undoCatMemory', req: { method: 'POST', path: '/api/cats/cat-alpha/memory/undo', body: {} }, rule: 'POST /api/cats/:catId/memory/undo' },
  { name: 'triggerLookAround', req: { method: 'POST', path: '/api/cats/cat-alpha/look-around', body: {} }, rule: 'POST /api/cats/:catId/look-around' },
  { name: 'managePrWatch', req: { method: 'POST', path: '/api/cats/cat-alpha/pr-watch', body: {} }, rule: 'POST /api/cats/:catId/pr-watch' },

  // dispatch
  { name: 'listCatDispatches', req: { method: 'GET', path: '/api/cats/cat-alpha/dispatches' }, rule: 'GET /api/cats/:catId/dispatches' },
  { name: 'dispatchToCats', req: { method: 'POST', path: '/api/cats/cat-alpha/dispatch', body: {} }, rule: 'POST /api/cats/:catId/dispatch' },

  // files / activity / attachment preview download
  { name: 'listCatFiles (no query)', req: { method: 'GET', path: '/api/cats/cat-alpha/files' }, rule: 'GET /api/cats/:catId/files' },
  { name: 'listCatFiles (?path= relative path with %2F)', req: { method: 'GET', path: '/api/cats/cat-alpha/files?path=notes%2Ftodo.md' }, rule: 'GET /api/cats/:catId/files' },
  { name: 'readCatFile (?path= relative path with %2F)', req: { method: 'GET', path: '/api/cats/cat-alpha/files/read?path=notes%2Ftodo.md' }, rule: 'GET /api/cats/:catId/files/read' },
  { name: 'getCatActivity', req: { method: 'GET', path: '/api/cats/cat-alpha/activity' }, rule: 'GET /api/cats/:catId/activity' },
  { name: 'getCatActivity (?limit=)', req: { method: 'GET', path: '/api/cats/cat-alpha/activity?limit=50' }, rule: 'GET /api/cats/:catId/activity' },
  { name: 'fetchAuthorizedAttachmentBlobUrl (preview_url from sidecar)', req: { method: 'GET', path: '/api/cats/cat-alpha/attachments/att_123/content', responseType: 'blob' }, rule: 'GET /api/cats/:catId/attachments/:attachmentId/content' },

  // normalisation / pass-through nuances
  { name: 'omitted method defaults to GET', req: { path: '/api/cats/cat-alpha' }, rule: 'GET /api/cats/:catId' },
  { name: 'lowercase method is normalised', req: { method: 'post', path: '/api/cats/cat-alpha/pause', body: {} }, rule: 'POST /api/cats/:catId/pause' },
  { name: 'mixed-case method is normalised', req: { method: 'Patch', path: '/api/cats/cat-alpha/automations/auto_7', body: {} }, rule: 'PATCH /api/cats/:catId/automations/:automationId' },
  { name: 'query string may contain encoded dots/slashes (not whitelist-matched)', req: { method: 'GET', path: '/api/cats/cat-alpha/files/read?path=a%2Fb%2Ec' }, rule: 'GET /api/cats/:catId/files/read' },
  { name: 'ids may use dots, underscores, colons, @, +, ~', req: { method: 'GET', path: '/api/cats/cat.v2_1:a@b+c~d' }, rule: 'GET /api/cats/:catId' },
  { name: 'percent-encoded catId with spaces/CJK/# via encodeURIComponent', req: { method: 'GET', path: '/api/cats/cat%20%E7%8C%AB%231' }, rule: 'GET /api/cats/:catId' },
  { name: 'percent-encoded catId on PATCH', req: { method: 'PATCH', path: '/api/cats/cat%20%E7%8C%AB%231', body: {} }, rule: 'PATCH /api/cats/:catId' },
  { name: 'percent-encoded catId on nested read route', req: { method: 'GET', path: '/api/cats/cat%20%E7%8C%AB%231/chat/messages' }, rule: 'GET /api/cats/:catId/chat/messages' },
  { name: 'percent-encoded catId and runId', req: { method: 'POST', path: '/api/cats/cat%20%E7%8C%AB%231/runs/run%20%231/cancel', body: {} }, rule: 'POST /api/cats/:catId/runs/:runId/cancel' },
  { name: 'percent-encoded groupId and member catId', req: { method: 'DELETE', path: '/api/cats/groups/grp%20%E7%BE%A4/members/cat%20%E7%8C%AB%231' }, rule: 'DELETE /api/cats/groups/:groupId/members/:catId' },
  { name: 'percent-encoded catId and runId with CJK', req: { method: 'POST', path: '/api/cats/cat%20%E7%8C%AB%231/runs/run%20%E8%B7%91%231/cancel', body: {} }, rule: 'POST /api/cats/:catId/runs/:runId/cancel' },
  { name: 'percent-encoded catId and automationId', req: { method: 'POST', path: '/api/cats/cat%20%E7%8C%AB%231/automations/auto%20%E8%87%AA%231/run', body: {} }, rule: 'POST /api/cats/:catId/automations/:automationId/run' },
  { name: 'percent-encoded catId and attachmentId on preview blob', req: { method: 'GET', path: '/api/cats/cat%20%E7%8C%AB%231/attachments/att%20%E9%99%841/content', responseType: 'blob' }, rule: 'GET /api/cats/:catId/attachments/:attachmentId/content' },
  { name: 'encodeURIComponent keeps !*()\' raw in catId', req: { method: 'GET', path: "/api/cats/cat(1)!*'" }, rule: 'GET /api/cats/:catId' },
  { name: 'percent-encoded semicolon/bang in catId decode to data', req: { method: 'GET', path: '/api/cats/cat%3B%21' }, rule: 'GET /api/cats/:catId' },
]

describe('B-IPC-GATE: evaluateCatsIpcRequest allowlist (renderer-audited routes)', () => {
  it.each(ALLOWED_CASES)('allows $name', ({ req, rule }) => {
    const decision = evaluateCatsIpcRequest(req)
    expect(decision, JSON.stringify(req)).toMatchObject({
      allowed: true,
      ok: true,
      method: rule.split(' ')[0],
      rule,
    })
    if (decision.allowed) {
      const rawPath = req.path as string
      // Pass-through contract: original path (including query) is returned verbatim.
      expect(decision.path).toBe(rawPath)
      expect(decision.pathname).toBe(rawPath.split('?')[0])
      expect(decision.method).toBe(rule.split(' ')[0])
    }
  })

  it('every declared rule is reachable with a safe sample segment', () => {
    for (const rule of CATS_IPC_REQUEST_RULES) {
      const sample = rule.pattern.replace(/:[A-Za-z][A-Za-z0-9]*/g, 'sample-id')
      const decision = evaluateCatsIpcRequest({ method: rule.method, path: sample })
      expect(decision.allowed, `${rule.method} ${rule.pattern}`).toBe(true)
      if (decision.allowed) expect(decision.rule).toBe(`${rule.method} ${rule.pattern}`)
    }
  })

  it('does not mutate a frozen request and keeps body/headers for the caller to pass through', () => {
    const req = Object.freeze({
      method: 'POST',
      path: '/api/cats/cat-alpha/automations/auto_1/run?x=1',
      body: Object.freeze({ enabled: true }),
      headers: Object.freeze({ 'If-Match': '7' }),
      responseType: 'json',
    })
    const snapshot = JSON.stringify(req)
    const decision = evaluateCatsIpcRequest(req)
    expect(decision.allowed).toBe(true)
    expect(JSON.stringify(req)).toBe(snapshot)
    expect(req.path).toBe('/api/cats/cat-alpha/automations/auto_1/run?x=1')
  })
})

// ---------------------------------------------------------------------------
// 2. Malformed requests: 400 IPC_REQUEST_INVALID
// ---------------------------------------------------------------------------
const INVALID_CASES: Array<{ name: string; req: unknown; reason?: string }> = [
  { name: 'undefined request', req: undefined, reason: 'request_not_object' },
  { name: 'null request', req: null, reason: 'request_not_object' },
  { name: 'string request', req: 'GET /api/cats/models', reason: 'request_not_object' },
  { name: 'number request', req: 42, reason: 'request_not_object' },
  { name: 'boolean request', req: true, reason: 'request_not_object' },
  { name: 'array request', req: [], reason: 'request_not_object' },
  { name: 'array carrying path/method is still not an object envelope', req: Object.assign([], { method: 'GET', path: '/api/cats/models' }), reason: 'request_not_object' },
  { name: 'empty object (path missing)', req: {}, reason: 'path_missing' },
  { name: 'null path', req: { method: 'GET', path: null }, reason: 'path_missing' },
  { name: 'undefined path with valid-looking method', req: { method: 'GET', path: undefined }, reason: 'path_missing' },
  { name: 'numeric path', req: { method: 'GET', path: 123 }, reason: 'path_not_string' },
  { name: 'object path', req: { method: 'GET', path: { href: '/api/cats/models' } }, reason: 'path_not_string' },
  { name: 'empty path', req: { method: 'GET', path: '' }, reason: 'path_empty' },
  { name: 'path over 2048 chars', req: { method: 'GET', path: '/api/cats/models?' + 'a'.repeat(2100) }, reason: 'path_too_long' },

  // illegal / malformed methods
  { name: 'method TRACE', req: { method: 'TRACE', path: '/api/cats/models' }, reason: 'method_invalid' },
  { name: 'method HEAD', req: { method: 'HEAD', path: '/api/cats/models' }, reason: 'method_invalid' },
  { name: 'method OPTIONS', req: { method: 'OPTIONS', path: '/api/cats/models' }, reason: 'method_invalid' },
  { name: 'method CONNECT', req: { method: 'CONNECT', path: '/api/cats/models' }, reason: 'method_invalid' },
  { name: 'method COPY', req: { method: 'COPY', path: '/api/cats/models' }, reason: 'method_invalid' },
  { name: 'empty-string method', req: { method: '', path: '/api/cats/models' }, reason: 'method_invalid' },
  { name: 'whitespace-padded method', req: { method: ' GET', path: '/api/cats/models' }, reason: 'method_invalid' },
  { name: 'method with inner space', req: { method: 'G ET', path: '/api/cats/models' }, reason: 'method_invalid' },
  { name: 'null method (explicit, not omitted)', req: { method: null, path: '/api/cats/models' }, reason: 'method_invalid' },
  { name: 'numeric method', req: { method: 1, path: '/api/cats/models' }, reason: 'method_invalid' },
  { name: 'object method', req: { method: { toString: () => 'GET' }, path: '/api/cats/models' }, reason: 'method_invalid' },

  // backslash (anywhere in the raw path)
  { name: 'backslash before path', req: { method: 'GET', path: '\\api\\cats\\models' }, reason: 'path_contains_backslash' },
  { name: 'backslash inside pathname traversal', req: { method: 'GET', path: '/api/cats\\..\\admin' }, reason: 'path_contains_backslash' },
  { name: 'backslash in query', req: { method: 'GET', path: '/api/cats/models?x=\\..' }, reason: 'path_contains_backslash' },

  // NUL / control / whitespace
  { name: 'NUL in pathname', req: { method: 'GET', path: '/api/cats/models\u0000' }, reason: 'path_contains_control_char' },
  { name: 'NUL in query', req: { method: 'GET', path: '/api/cats/models?x=\u0000' }, reason: 'path_contains_control_char' },
  { name: 'encoded NUL in pathname', req: { method: 'GET', path: '/api/cats/models%00' }, reason: 'path_encoded_traversal' },
  { name: 'newline in path', req: { method: 'GET', path: '/api/cats/models\nX-Injected: 1' }, reason: 'path_contains_control_char' },
  { name: 'CRLF in path', req: { method: 'GET', path: '/api/cats/models\r\n' }, reason: 'path_contains_control_char' },
  { name: 'tab in path', req: { method: 'GET', path: '/api/cats/models\t' }, reason: 'path_contains_control_char' },
  { name: 'raw space in pathname', req: { method: 'GET', path: '/api/cats/ models' }, reason: 'path_contains_control_char' },
  { name: 'trailing space in path', req: { method: 'GET', path: '/api/cats/models ' }, reason: 'path_contains_control_char' },
  { name: 'unicode whitespace in path', req: { method: 'GET', path: '/api/cats/models\u00a0' }, reason: 'path_contains_control_char' },

  // fragment
  { name: 'fragment after pathname', req: { method: 'GET', path: '/api/cats/models#frag' }, reason: 'path_contains_fragment' },
  { name: 'fragment after query', req: { method: 'GET', path: '/api/cats/models?x=1#frag' }, reason: 'path_contains_fragment' },

  // absolute URL / protocol-relative / non-/api
  { name: 'absolute http URL', req: { method: 'GET', path: 'http://127.0.0.1:43123/api/cats/models' }, reason: 'path_absolute_url' },
  { name: 'absolute https URL', req: { method: 'GET', path: 'https://evil.example/api/cats/models' }, reason: 'path_absolute_url' },
  { name: 'absolute file URL', req: { method: 'GET', path: 'file:///api/cats/models' }, reason: 'path_absolute_url' },
  { name: 'protocol-relative //host', req: { method: 'GET', path: '//evil.example/api/cats/models' }, reason: 'path_protocol_relative' },
  { name: 'protocol-relative //api', req: { method: 'GET', path: '//api/cats/models' }, reason: 'path_protocol_relative' },
  { name: 'non-/api relative path', req: { method: 'GET', path: '/cats/models' }, reason: 'path_not_api' },
  { name: 'missing leading slash', req: { method: 'GET', path: 'api/cats/models' }, reason: 'path_not_api' },
  { name: 'uppercase /API prefix', req: { method: 'GET', path: '/API/cats/models' }, reason: 'path_not_api' },
  { name: 'bare /api', req: { method: 'GET', path: '/api' }, reason: 'path_not_api' },

  // empty segments in pathname
  { name: 'double slash after /api', req: { method: 'GET', path: '/api//cats/models' }, reason: 'path_double_slash' },
  { name: 'double slash between segments', req: { method: 'GET', path: '/api/cats//models' }, reason: 'path_double_slash' },

  // dot segments (plain)
  { name: 'dot segment mid-path', req: { method: 'GET', path: '/api/cats/./models' }, reason: 'path_dot_segment' },
  { name: 'dotdot segment traversal', req: { method: 'GET', path: '/api/cats/../admin/users' }, reason: 'path_dot_segment' },
  { name: 'nested dotdot traversal', req: { method: 'GET', path: '/api/cats/cat-alpha/../../admin' }, reason: 'path_dot_segment' },
  { name: 'leading dotdot traversal', req: { method: 'GET', path: '/api/../admin' }, reason: 'path_dot_segment' },
  { name: 'trailing dotdot', req: { method: 'GET', path: '/api/cats/..' }, reason: 'path_dot_segment' },
  { name: 'dot segment in query is harmless but dot segment in pathname rejected', req: { method: 'GET', path: '/api/cats/./groups?state=active' }, reason: 'path_dot_segment' },

  // encoded traversal / separators (pathname only; queries may legitimately use %2F)
  { name: 'encoded .. segment', req: { method: 'GET', path: '/api/cats/%2e%2e/admin' }, reason: 'path_encoded_traversal' },
  { name: 'uppercase encoded .. segment', req: { method: 'GET', path: '/api/cats/%2E%2E/admin' }, reason: 'path_encoded_traversal' },
  { name: 'encoded slash traversal', req: { method: 'GET', path: '/api/cats/..%2fadmin' }, reason: 'path_encoded_traversal' },
  { name: 'encoded slash alone', req: { method: 'GET', path: '/api/cats/%2fadmin' }, reason: 'path_encoded_traversal' },
  { name: 'encoded backslash traversal', req: { method: 'GET', path: '/api/cats/..%5cadmin' }, reason: 'path_encoded_traversal' },
  { name: 'uppercase encoded backslash', req: { method: 'GET', path: '/api/cats/..%5Cadmin' }, reason: 'path_encoded_traversal' },
  { name: 'encoded dot segment', req: { method: 'GET', path: '/api/cats/%2e/models' }, reason: 'path_encoded_traversal' },
  { name: 'double-encoded dotdot', req: { method: 'GET', path: '/api/cats/%252e%252e/admin' }, reason: 'path_encoded_traversal' },
  { name: 'double-encoded slash', req: { method: 'GET', path: '/api/cats/%252fadmin' }, reason: 'path_encoded_traversal' },
  { name: 'encoded slash after dynamic segment', req: { method: 'GET', path: '/api/cats/cat-alpha%2Fadmin/chat' }, reason: 'path_encoded_traversal' },
  { name: 'malformed percent-encoding in pathname segment', req: { method: 'GET', path: '/api/cats/cat%ZZ' }, reason: 'path_encoded_traversal' },
  { name: 'double-encoded percent in pathname segment', req: { method: 'GET', path: '/api/cats/cat%252fadmin' }, reason: 'path_encoded_traversal' },
  { name: 'double slash after dynamic cat segment', req: { method: 'GET', path: '/api/cats/cat-alpha//chat' }, reason: 'path_double_slash' },
  { name: 'percent-encoded .. as sole catId', req: { method: 'GET', path: '/api/cats/%2e%2e' }, reason: 'path_encoded_traversal' },
  { name: 'percent-encoded . as sole catId', req: { method: 'GET', path: '/api/cats/%2E' }, reason: 'path_encoded_traversal' },
  { name: 'mixed encoded .. prefix in catId', req: { method: 'GET', path: '/api/cats/%2e./admin' }, reason: 'path_encoded_traversal' },
  { name: 'percent-encoded traversal inside catId with suffix', req: { method: 'GET', path: '/api/cats/cat%2Fsub%2F..%2Fadmin' }, reason: 'path_encoded_traversal' },
  { name: 'percent-encoded backslash inside catId', req: { method: 'GET', path: '/api/cats/cat%5Cadmin' }, reason: 'path_encoded_traversal' },
  { name: 'percent-encoded NUL prefix in catId', req: { method: 'GET', path: '/api/cats/cat%00admin' }, reason: 'path_encoded_traversal' },
  { name: 'double-encoded traversal as catId', req: { method: 'GET', path: '/api/cats/cat%252e%252e' }, reason: 'path_encoded_traversal' },
  { name: 'encoded slash in runId', req: { method: 'POST', path: '/api/cats/cat-alpha/runs/run%2F1/cancel', body: {} }, reason: 'path_encoded_traversal' },
  { name: 'encoded dotdot runId', req: { method: 'GET', path: '/api/cats/cat-alpha/runs/%2e%2e/events' }, reason: 'path_encoded_traversal' },
  { name: 'encoded tab in catId', req: { method: 'GET', path: '/api/cats/cat%09tab' }, reason: 'path_encoded_traversal' },
  { name: 'encoded newline in catId', req: { method: 'GET', path: '/api/cats/cat%0Anl' }, reason: 'path_encoded_traversal' },
  { name: 'encoded DEL in catId', req: { method: 'GET', path: '/api/cats/cat%7Fdel' }, reason: 'path_encoded_traversal' },
  { name: 'encoded C1 control in catId', req: { method: 'GET', path: '/api/cats/cat%C2%85x' }, reason: 'path_encoded_traversal' },
  { name: 'truncated percent escape in catId', req: { method: 'GET', path: '/api/cats/cat%' }, reason: 'path_encoded_traversal' },
  { name: 'truncated UTF-8 percent escape in catId', req: { method: 'GET', path: '/api/cats/cat%E7%8C' }, reason: 'path_encoded_traversal' },
  { name: 'overlong/surrogate UTF-8 percent escape in catId', req: { method: 'GET', path: '/api/cats/cat%ED%A0%80' }, reason: 'path_encoded_traversal' },
  { name: 'encoded traversal in literal-position segment', req: { method: 'GET', path: '/api/%2e%2e/cats/models' }, reason: 'path_encoded_traversal' },
]

describe('B-IPC-GATE: malformed requests are rejected 400 IPC_REQUEST_INVALID', () => {
  it.each(INVALID_CASES)('rejects $name', ({ req, reason }) => {
    const decision = evaluateCatsIpcRequest(req)
    expect(decision).toMatchObject({
      allowed: false,
      ok: false,
      status: 400,
      code: 'IPC_REQUEST_INVALID',
      ...(reason ? { reason } : {}),
    })
    const envelope = createCatsIpcGateRejection(decision as CatsIpcGateReject)
    expect(envelope).toEqual({
      ok: false,
      status: 400,
      error: { code: 'IPC_REQUEST_INVALID', message: expect.any(String) },
    })
  })
})

// ---------------------------------------------------------------------------
// 3. Out-of-policy requests: 403 IPC_ROUTE_NOT_ALLOWED (default deny)
// ---------------------------------------------------------------------------
const FORBIDDEN_CASES: Array<{ name: string; req: Record<string, unknown>; reason?: string }> = [
  // /api/admin/* and other non-cats API namespaces
  { name: 'GET /api/admin', req: { method: 'GET', path: '/api/admin' } },
  { name: 'GET /api/admin/users', req: { method: 'GET', path: '/api/admin/users' } },
  { name: 'POST /api/admin/backup', req: { method: 'POST', path: '/api/admin/backup', body: {} } },
  { name: 'DELETE /api/admin/all', req: { method: 'DELETE', path: '/api/admin/all' } },
  { name: 'GET /api/health', req: { method: 'GET', path: '/api/health' } },
  { name: 'POST /api/auth/session', req: { method: 'POST', path: '/api/auth/session', body: {} } },
  { name: 'POST /api/cats/auth/session', req: { method: 'POST', path: '/api/cats/auth/session', body: {} } },
  { name: 'POST /api/cats/backup', req: { method: 'POST', path: '/api/cats/backup', body: {} } },
  { name: 'GET /api/cats/access/requests', req: { method: 'GET', path: '/api/cats/access/requests' } },
  { name: 'GET /api/cats/outbox', req: { method: 'GET', path: '/api/cats/outbox' } },
  { name: 'GET /api/cats/events', req: { method: 'GET', path: '/api/cats/events' } },
  { name: 'POST /api/cats/webhooks/github/cat-alpha', req: { method: 'POST', path: '/api/cats/webhooks/github/cat-alpha', body: {} } },
  { name: 'POST /api/cats/webhooks/lark/cat-alpha', req: { method: 'POST', path: '/api/cats/webhooks/lark/cat-alpha', body: {} } },
  { name: 'GET /api/cats/outbox (single-segment collection, not renderer-audited)', req: { method: 'GET', path: '/api/cats/outbox' }, reason: 'route_not_allowed' },
  { name: 'GET /api/cats/events (single-segment collection, not renderer-audited)', req: { method: 'GET', path: '/api/cats/events' }, reason: 'route_not_allowed' },
  { name: 'GET /api/cats/items (typed IPC only, must not leak through :catId wildcard)', req: { method: 'GET', path: '/api/cats/items' }, reason: 'route_not_allowed' },
  { name: 'GET /api/cats/health (reserved collection name)', req: { method: 'GET', path: '/api/cats/health' }, reason: 'route_not_allowed' },
  { name: 'GET /api/cats/backup (reserved collection name)', req: { method: 'GET', path: '/api/cats/backup' }, reason: 'route_not_allowed' },
  { name: 'GET /api/cats/cats (reserved collection name)', req: { method: 'GET', path: '/api/cats/cats' }, reason: 'route_not_allowed' },
  { name: 'GET /api/cats/%6dodels (encoded reserved collection must not pass :catId wildcard)', req: { method: 'GET', path: '/api/cats/%6dodels' }, reason: 'route_not_allowed' },
  { name: 'GET /api/cats/%68ealth (encoded reserved health)', req: { method: 'GET', path: '/api/cats/%68ealth' }, reason: 'route_not_allowed' },
  { name: 'GET /api/cats/out%62ox (encoded reserved outbox)', req: { method: 'GET', path: '/api/cats/out%62ox' }, reason: 'route_not_allowed' },
  { name: 'DELETE /api/cats/outbox (reserved name also excluded from :catId write wildcard)', req: { method: 'DELETE', path: '/api/cats/outbox' }, reason: 'route_not_allowed' },
  { name: 'POST /api/cats/items/item_1/decide (typed IPC only)', req: { method: 'POST', path: '/api/cats/items/item_1/decide', body: {} } },

  // unlisted /api/cats/* paths (incl. the /api/cats/unknown family)
  { name: 'GET /api/cats/unknown/unknown-route', req: { method: 'GET', path: '/api/cats/unknown/unknown-route' } },
  { name: 'GET /api/cats/unknown/admin', req: { method: 'GET', path: '/api/cats/unknown/admin' } },
  { name: 'GET /api/cats/cat-alpha/unknown', req: { method: 'GET', path: '/api/cats/cat-alpha/unknown' } },
  { name: 'GET /api/cats/cat-alpha/admin', req: { method: 'GET', path: '/api/cats/cat-alpha/admin' } },
  { name: 'GET /api/cats/models/extra', req: { method: 'GET', path: '/api/cats/models/extra' } },
  { name: 'GET /api/cats/models/ (trailing slash)', req: { method: 'GET', path: '/api/cats/models/' } },
  { name: 'GET /api/cats/ (trailing slash, no wildcard segment)', req: { method: 'GET', path: '/api/cats/' } },
  { name: 'GET /api/cats/groups/grp_1/messages (only POST exists)', req: { method: 'GET', path: '/api/cats/groups/grp_1/messages' } },
  { name: 'GET /api/cats/groups/grp_1/members/cat-alpha (only DELETE exists)', req: { method: 'GET', path: '/api/cats/groups/grp_1/members/cat-alpha' } },
  { name: 'GET /api/cats/cat-alpha/dispatch (only POST)', req: { method: 'GET', path: '/api/cats/cat-alpha/dispatch' } },
  { name: 'POST /api/cats/cat-alpha/dispatches (only GET)', req: { method: 'POST', path: '/api/cats/cat-alpha/dispatches', body: {} } },
  { name: 'GET /api/cats/cat-alpha/attachments/att_1/content/extra', req: { method: 'GET', path: '/api/cats/cat-alpha/attachments/att_1/content/extra' } },
  { name: 'GET /api/cats/cat-alpha/attachments/att_1 (missing /content)', req: { method: 'GET', path: '/api/cats/cat-alpha/attachments/att_1' } },
  { name: 'GET /api/cats/Cat-Alpha (case mismatch on literal is irrelevant, but deeper model cap is not)', req: { method: 'POST', path: '/api/cats/Cat-Alpha', body: {} } },

  // /api/cats/groups vs :catId shadowing: shape-valid reads land on cat_id=groups -> sidecar 404,
  // but unlisted write shapes for reserved collection names are still denied where no rule exists.
  { name: 'PUT /api/cats/groups', req: { method: 'PUT', path: '/api/cats/groups', body: {} } },
  { name: 'POST /api/cats/models', req: { method: 'POST', path: '/api/cats/models', body: {} } },
  { name: 'POST /api/cats/usage', req: { method: 'POST', path: '/api/cats/usage', body: {} } },
  { name: 'PUT /api/cats/usage', req: { method: 'PUT', path: '/api/cats/usage', body: {} } },

  // method vs route mismatch (read/write boundary)
  { name: 'PUT /api/cats/cat-alpha (only GET/PATCH/DELETE)', req: { method: 'PUT', path: '/api/cats/cat-alpha', body: {} }, reason: 'method_not_allowed_for_route' },
  { name: 'POST /api/cats/cat-alpha/chat/generations (read-only GET)', req: { method: 'POST', path: '/api/cats/cat-alpha/chat/generations', body: {} }, reason: 'method_not_allowed_for_route' },
  { name: 'DELETE /api/cats/cat-alpha/chat/messages (read-only GET)', req: { method: 'DELETE', path: '/api/cats/cat-alpha/chat/messages' }, reason: 'method_not_allowed_for_route' },
  { name: 'POST /api/cats/cat-alpha/automations/auto_1 (PATCH/DELETE only)', req: { method: 'POST', path: '/api/cats/cat-alpha/automations/auto_1', body: {} }, reason: 'method_not_allowed_for_route' },
  { name: 'GET /api/cats/cat-alpha/automations/auto_1/run (POST only)', req: { method: 'GET', path: '/api/cats/cat-alpha/automations/auto_1/run' }, reason: 'method_not_allowed_for_route' },
  { name: 'DELETE /api/cats/cat-alpha/automations (no collection DELETE)', req: { method: 'DELETE', path: '/api/cats/cat-alpha/automations' }, reason: 'method_not_allowed_for_route' },
  { name: 'GET /api/cats/cat-alpha/tools/mcp-call (POST only)', req: { method: 'GET', path: '/api/cats/cat-alpha/tools/mcp-call' }, reason: 'method_not_allowed_for_route' },
  { name: 'POST /api/cats/cat-alpha/tool-policy (GET/PUT only)', req: { method: 'POST', path: '/api/cats/cat-alpha/tool-policy', body: {} }, reason: 'method_not_allowed_for_route' },
  { name: 'PATCH /api/cats/cat-alpha/tool-policy (GET/PUT only)', req: { method: 'PATCH', path: '/api/cats/cat-alpha/tool-policy', body: {} }, reason: 'method_not_allowed_for_route' },
  { name: 'DELETE /api/cats/cat-alpha/tool-policy (GET/PUT only)', req: { method: 'DELETE', path: '/api/cats/cat-alpha/tool-policy' }, reason: 'method_not_allowed_for_route' },
  { name: 'GET /api/cats/cat-alpha/connectors/feishu/qr/start (POST only)', req: { method: 'GET', path: '/api/cats/cat-alpha/connectors/feishu/qr/start' }, reason: 'method_not_allowed_for_route' },
  { name: 'PUT /api/cats/cat-alpha/connectors/conn_1 (PATCH/DELETE only)', req: { method: 'PUT', path: '/api/cats/cat-alpha/connectors/conn_1', body: {} }, reason: 'method_not_allowed_for_route' },
  { name: 'POST /api/cats/cat-alpha/files (GET only)', req: { method: 'POST', path: '/api/cats/cat-alpha/files', body: {} }, reason: 'method_not_allowed_for_route' },
  { name: 'DELETE /api/cats/cat-alpha/attachments/att_1/content (GET only)', req: { method: 'DELETE', path: '/api/cats/cat-alpha/attachments/att_1/content' }, reason: 'method_not_allowed_for_route' },
  { name: 'PATCH /api/cats/cat-alpha/memory/history (GET only)', req: { method: 'PATCH', path: '/api/cats/cat-alpha/memory/history', body: {} }, reason: 'method_not_allowed_for_route' },
  { name: 'GET /api/cats/cat-alpha/memory/undo (POST only)', req: { method: 'GET', path: '/api/cats/cat-alpha/memory/undo' }, reason: 'method_not_allowed_for_route' },
  { name: 'PUT /api/cats/cat-alpha/memory/soul (route is POST /api/cats/memory/soul)', req: { method: 'PUT', path: '/api/cats/cat-alpha/memory/soul', body: {} } },
  { name: 'PATCH /api/cats/cat-alpha/connectors/feishu/qr/start', req: { method: 'PATCH', path: '/api/cats/cat-alpha/connectors/feishu/qr/start', body: {} }, reason: 'method_not_allowed_for_route' },
  { name: 'DELETE /api/cats/groups/grp_1/archive (POST only)', req: { method: 'DELETE', path: '/api/cats/groups/grp_1/archive' }, reason: 'method_not_allowed_for_route' },
  { name: 'POST /api/cats/groups/grp_1 (GET only)', req: { method: 'POST', path: '/api/cats/groups/grp_1', body: {} }, reason: 'method_not_allowed_for_route' },

  // encoded literals are never decoded for matching; dynamic ids follow the decode-once rule
  { name: 'percent-encoded literal prefix (%63ats) cannot match /api/cats', req: { method: 'GET', path: '/api/%63ats/models' }, reason: 'route_not_allowed' },
  { name: 'percent-encoded literal segment (/handoff/%69tems) cannot match literal route', req: { method: 'GET', path: '/api/cats/handoff/%69tems' }, reason: 'route_not_allowed' },
  { name: 'encoded reserved collection stays excluded from :catId wildcard', req: { method: 'GET', path: '/api/cats/%6dodels' }, reason: 'route_not_allowed' },
]

describe('B-IPC-GATE: out-of-policy requests are rejected 403 IPC_ROUTE_NOT_ALLOWED', () => {
  it.each(FORBIDDEN_CASES)('rejects $name', ({ req, reason }) => {
    const decision = evaluateCatsIpcRequest(req)
    expect(decision).toMatchObject({
      allowed: false,
      ok: false,
      status: 403,
      code: 'IPC_ROUTE_NOT_ALLOWED',
      ...(reason ? { reason } : {}),
    })
    const envelope = createCatsIpcGateRejection(decision as CatsIpcGateReject)
    expect(envelope).toEqual({
      ok: false,
      status: 403,
      error: { code: 'IPC_ROUTE_NOT_ALLOWED', message: expect.any(String) },
    })
  })

  it('GET /api/cats/<single-segment> is the legitimate getCat wildcard shape (documented boundary)', () => {
    // catsApi.getCat sends GET /api/cats/{cat_id}; a shape-level gate cannot tell a
    // non-existent cat id from an existing one, so `GET /api/cats/unknown` passes the
    // gate and the sidecar decides existence (404 cat_not_found). Any other shape
    // under `unknown` or any write method is denied above.
    const decision = evaluateCatsIpcRequest({ method: 'GET', path: '/api/cats/unknown' })
    expect(decision).toMatchObject({ allowed: true, rule: 'GET /api/cats/:catId', pathname: '/api/cats/unknown' })
    expect(evaluateCatsIpcRequest({ method: 'GET', path: '/api/cats/unknown/unknown' })).toMatchObject({
      allowed: false,
      status: 403,
      code: 'IPC_ROUTE_NOT_ALLOWED',
    })
    expect(evaluateCatsIpcRequest({ method: 'POST', path: '/api/cats/unknown', body: {} })).toMatchObject({
      allowed: false,
      status: 403,
      code: 'IPC_ROUTE_NOT_ALLOWED',
    })
  })
})

// ---------------------------------------------------------------------------
// 4. Rejection envelopes: compatible with CatsBridgeResponse, no sensitive echo
// ---------------------------------------------------------------------------
describe('B-IPC-GATE: rejection envelope safety and never-throw contract', () => {
  it('echoes no request data (path, query, body, headers) in rejection messages', () => {
    const secretReq = {
      method: 'POST',
      path: '/api/admin/secret-token-abc123/delete?api_key=SUPERSECRET#frag',
      body: { password: 'hunter2' },
      headers: { Authorization: 'Bearer TOP-SECRET-TOKEN' },
    }
    const decision = evaluateCatsIpcRequest(secretReq)
    expect(decision.allowed).toBe(false)
    if (decision.allowed) throw new Error('expected rejection')
    expect(decision.status).toBe(400)
    expect(decision.code).toBe('IPC_REQUEST_INVALID')
    const envelope = createCatsIpcGateRejection(decision)
    const serialized = JSON.stringify(envelope)
    for (const forbidden of ['SUPERSECRET', 'secret-token', 'api_key', 'hunter2', 'TOP-SECRET', 'Authorization', '/api/admin']) {
      expect(serialized).not.toContain(forbidden)
    }
    expect(envelope.error.message.length).toBeGreaterThan(0)
    expect(envelope.error.message.length).toBeLessThanOrEqual(120)
  })

  it('does not echo forbidden-route paths in 403 messages either', () => {
    const decision = evaluateCatsIpcRequest({ method: 'GET', path: '/api/admin/internal-tenant-42/keys' })
    expect(decision).toMatchObject({ allowed: false, status: 403, code: 'IPC_ROUTE_NOT_ALLOWED' })
    const envelope = createCatsIpcGateRejection(decision as CatsIpcGateReject)
    expect(JSON.stringify(envelope)).not.toContain('internal-tenant')
    expect(JSON.stringify(envelope)).not.toContain('/api/admin')
  })

  it('never throws on hostile getters / proxies and fails closed', () => {
    const throwingMethod = {
      get method(): string {
        throw new Error('boom-method')
      },
      path: '/api/cats/models',
    }
    const throwingPath = {
      method: 'GET',
      get path(): string {
        throw new Error('boom-path')
      },
    }
    const hostileProxy = new Proxy(
      {},
      {
        get() {
          throw new Error('boom-proxy')
        },
        has() {
          throw new Error('boom-has')
        },
      }
    )
    for (const hostile of [throwingMethod, throwingPath, hostileProxy]) {
      let decision: ReturnType<typeof evaluateCatsIpcRequest> | undefined
      expect(() => {
        decision = evaluateCatsIpcRequest(hostile)
      }).not.toThrow()
      expect(decision).toMatchObject({ allowed: false, status: 400, code: 'IPC_REQUEST_INVALID' })
    }
  })
})

// ---------------------------------------------------------------------------
// 5. Renderer audit coverage sync (keeps whitelist aligned with catsApi.ts)
// ---------------------------------------------------------------------------
describe('B-IPC-GATE: whitelist covers every audited renderer request path shape', () => {
  const catsApiSource = readRepo('src/renderer/src/services/catsApi.ts')

  function extractCatsApiShapes(source: string): string[] {
    const shapes = new Set<string>()
    for (const line of source.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue
      const re = /(['"`])(\/api\/[^'"`]*)\1/g
      let match: RegExpExecArray | null
      while ((match = re.exec(line))) {
        let literal = match[2]
        // `/api/cats/` is the isSafeCatsAttachmentPath prefix guard, not a request path.
        if (literal === '/api/cats/') continue
        literal = literal.replace(/\$\{encodeURIComponent\([^)]*\)\}/g, ':id')
        literal = literal.replace(/\$\{[A-Za-z]+\}/g, '')
        literal = literal.split('?')[0]
        shapes.add(literal)
      }
    }
    return [...shapes].sort()
  }

  const whitelistShapes = new Set(CATS_IPC_REQUEST_RULES.map(rule => normalizeShape(rule.pattern)))
  const auditedShapes = extractCatsApiShapes(catsApiSource)

  it('every /api/cats path literal in the renderer catsApi.ts is covered by a whitelist rule', () => {
    expect(auditedShapes.length).toBeGreaterThan(40)
    const missing = auditedShapes.filter(shape => !whitelistShapes.has(shape))
    expect(missing).toEqual([])
  })

  it('covers the attachment preview route produced by sidecar attachment_preview_url', () => {
    const attachmentsSource = readRepo('sidecar/cats-runtime/cats/attachments.py')
    expect(attachmentsSource).toContain('return f"/api/cats/{cat_id}/attachments/{attachment_id}/content"')
    expect(whitelistShapes.has('/api/cats/:id/attachments/:id/content')).toBe(true)
  })

  it('has no dead whitelist shape beyond audited renderer literals + attachment preview', () => {
    const expected = new Set([...auditedShapes, '/api/cats/:id/attachments/:id/content'])
    const unexpected = [...whitelistShapes].filter(shape => !expected.has(shape))
    expect(unexpected).toEqual([])
  })

  it('every whitelisted shape is reachable with a concrete sample for at least one method', () => {
    for (const rule of CATS_IPC_REQUEST_RULES) {
      const sample = rule.pattern.replace(/:[A-Za-z][A-Za-z0-9]*/g, 'sample-id')
      expect(evaluateCatsIpcRequest({ method: rule.method, path: sample }).allowed, `${rule.method} ${rule.pattern}`).toBe(true)
    }
  })
})

// ---------------------------------------------------------------------------
// 6. Static wiring assertions over src/main/index.ts and gate module purity
// ---------------------------------------------------------------------------
describe('B-IPC-GATE: index.ts wiring (static contract)', () => {
  const indexSource = readRepo('src/main/index.ts')
  const gateSource = readRepo('src/main/cats/catsIpcRequestGate.ts')

  const handlerStart = indexSource.indexOf("ipcMain.handle('cats:request'")
  const nextHandlerStart = indexSource.indexOf("ipcMain.handle('cats:sse-open'", handlerStart)
  const handlerBlock = indexSource.slice(handlerStart, nextHandlerStart)

  it('registers exactly one cats:request handler with the gate imported from the pure module', () => {
    expect(handlerStart).toBeGreaterThan(0)
    expect(nextHandlerStart).toBeGreaterThan(handlerStart)
    expect(indexSource.split("ipcMain.handle('cats:request'").length - 1).toBe(1)
    expect(indexSource).toContain(
      "import { createCatsIpcGateRejection, evaluateCatsIpcRequest } from './cats/catsIpcRequestGate'"
    )
  })

  it('evaluates the gate BEFORE catsSidecar.request and returns the rejection envelope early', () => {
    const gateCallIdx = handlerBlock.indexOf('evaluateCatsIpcRequest(req)')
    const rejectBranchIdx = handlerBlock.indexOf('if (!gateDecision.allowed)')
    const rejectReturnIdx = handlerBlock.indexOf('return createCatsIpcGateRejection(gateDecision)')
    const sidecarCallIdx = handlerBlock.indexOf('catsSidecar!.request(req)')

    expect(gateCallIdx).toBeGreaterThanOrEqual(0)
    expect(rejectBranchIdx).toBeGreaterThan(gateCallIdx)
    expect(rejectReturnIdx).toBeGreaterThan(rejectBranchIdx)
    expect(sidecarCallIdx).toBeGreaterThan(rejectReturnIdx)

    // Exactly one sidecar call and it is lexically after the gate + rejection return.
    expect(handlerBlock.split('catsSidecar!.request(req)').length - 1).toBe(1)
    expect(handlerBlock.split('evaluateCatsIpcRequest(req)').length - 1).toBe(1)
    expect(sidecarCallIdx).toBeGreaterThan(gateCallIdx)
  })

  it('rejection branch touches no sidecar and triggers no automation/WS/resume side effects', () => {
    const gateCallIdx = handlerBlock.indexOf('evaluateCatsIpcRequest(req)')
    const sidecarCallIdx = handlerBlock.indexOf('catsSidecar!.request(req)')
    const preSidecar = handlerBlock.slice(gateCallIdx, sidecarCallIdx)
    // Between gate evaluation and the sidecar call there is only the rejection guard + return.
    expect(preSidecar).toContain('if (!gateDecision.allowed) {')
    expect(preSidecar).toContain('return createCatsIpcGateRejection(gateDecision)')
    expect(preSidecar).not.toContain('catsSidecar!.getStatus')
    expect(preSidecar).not.toContain('catsSidecar!.ensureStarted')
    expect(preSidecar).not.toContain('startCatsAutomationIfAllowed')
    expect(preSidecar).not.toContain('syncFeishuWsConnections')
    expect(preSidecar).not.toContain('resumeAutomation')
    expect(preSidecar).not.toContain('catsAutomationRunner')

    // The handler's first side-effectful operation is the sidecar call itself:
    // no `catsSidecar!` mention appears anywhere between gate evaluation and the call.
    const firstSidecarMention = handlerBlock.indexOf('catsSidecar!')
    expect(firstSidecarMention).toBe(sidecarCallIdx)
    expect(handlerBlock.slice(gateCallIdx, firstSidecarMention)).not.toContain('catsSidecar')
  })

  it('keeps automation start / Feishu WS sync / failure-pause resume logic only after an allowed response', () => {
    const sidecarCallIdx = handlerBlock.indexOf('catsSidecar!.request(req)')
    const postSidecar = handlerBlock.slice(sidecarCallIdx)
    const automationIdx = postSidecar.indexOf('startCatsAutomationIfAllowed()')
    const wsIdx = postSidecar.indexOf('syncFeishuWsConnections?.()')
    const resumeIdx = postSidecar.indexOf('resumeAutomation(')
    expect(automationIdx).toBeGreaterThan(0)
    expect(wsIdx).toBeGreaterThan(0)
    expect(resumeIdx).toBeGreaterThan(0)
    expect(postSidecar).toContain("if (catsSidecar!.getStatus().state === 'ready') {")
    expect(postSidecar).toContain('return response')
    // None of these side effects exist inside the pre-sidecar gate/deny segment.
    const preSidecar = handlerBlock.slice(0, sidecarCallIdx)
    expect(preSidecar).not.toContain('startCatsAutomationIfAllowed()')
    expect(preSidecar).not.toContain('syncFeishuWsConnections?.()')
    expect(preSidecar).not.toContain('resumeAutomation(')
  })

  it('gate module stays pure: no electron / node imports and no I/O side effects', () => {
    // Strip comments so prose in the header/API docs cannot trip or hide assertions.
    const gateCode = gateSource.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    expect(gateCode).not.toMatch(/from\s+['"]electron['"]/)
    expect(gateCode).not.toMatch(/require\(\s*['"]electron['"]\s*\)/)
    expect(gateCode).not.toMatch(/from\s+['"]node:/)
    expect(gateCode).not.toMatch(/\bimport\s/)
    expect(gateCode).not.toMatch(/\brequire\s*\(/)
    expect(gateCode).not.toMatch(/\bfetch\s*\(/)
    expect(gateCode).not.toMatch(/ipcMain|ipcRenderer|BrowserWindow/)
    expect(gateCode).not.toMatch(/catsSidecar\??\.request/)
    // Only the exported pure functions + immutable tables leave the module.
    expect(gateSource).toContain('export function evaluateCatsIpcRequest(req: unknown): CatsIpcGateDecision')
    expect(gateSource).toContain('export function createCatsIpcGateRejection(decision: CatsIpcGateReject): CatsIpcGateRejectionEnvelope')
  })
})