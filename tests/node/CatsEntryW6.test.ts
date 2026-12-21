import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'

// Same lightweight module shims as CatsMcpCallPermissionGate.test.ts: importing
// entry.ts must not touch the real SQLite index, MCP bootstrap or agent engine.
vi.mock('../../src/main/session/SQLiteIndexService', () => {
  class SQLiteIndexService {
    async init(): Promise<void> {}
    async refresh(): Promise<void> {}
    async listSessions(): Promise<any[]> {
      return []
    }
    async search(): Promise<any[]> {
      return []
    }
    async close(): Promise<void> {}
  }
  return { SQLiteIndexService }
})

vi.mock('../../src/main/agent/mcp', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/main/agent/mcp')>()
  return {
    ...actual,
    ensureMcpManager: () => {
      throw new Error('WP6B helper test: MCP bootstrap must not be reached')
    },
    getMcpManager: () => undefined,
    connectMcpServers: async () => {
      throw new Error('WP6B helper test: MCP bootstrap must not be reached')
    },
    closeMcpConnections: async () => undefined,
  }
})

vi.mock('../../src/main/agent', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/main/agent')>()
  return {
    ...actual,
    createDefaultAgentEngine: () => {
      throw new Error('WP6B helper test: agent engine must not be created')
    },
  }
})

let findMatchingCatsMcpDenyRule: typeof import('../../src/main/host/entry')['findMatchingCatsMcpDenyRule']

const engineWithRules = (rules: unknown) =>
  ({ getPermissionEngine: () => ({ getRules: () => rules }) }) as any

const TOOL = 'mcp__ro__echo'

describe('WP6B findMatchingCatsMcpDenyRule (pure helper)', () => {
  beforeAll(async () => {
    process.env.NEXUS_HOST_EPOCH = 'wp6b-entry-helper-epoch'
    const port = Object.assign(new EventEmitter(), { postMessage: () => undefined })
    ;(process as any).parentPort = port
    ;({ findMatchingCatsMcpDenyRule } = await import('../../src/main/host/entry'))
  })

  afterAll(() => {
    delete (process as any).parentPort
  })

  it('returns null when the engine / PermissionEngine / rule table is absent or empty', () => {
    expect(findMatchingCatsMcpDenyRule(undefined, TOOL, { file_path: '/ws/secrets/a.txt' })).toBeNull()
    expect(findMatchingCatsMcpDenyRule({} as any, TOOL, { file_path: '/ws/secrets/a.txt' })).toBeNull()
    expect(findMatchingCatsMcpDenyRule({ getPermissionEngine: () => undefined } as any, TOOL, { file_path: '/ws/secrets/a.txt' })).toBeNull()
    expect(findMatchingCatsMcpDenyRule({ getPermissionEngine: () => ({}) } as any, TOOL, { file_path: '/ws/secrets/a.txt' })).toBeNull()
    expect(findMatchingCatsMcpDenyRule(engineWithRules([]), TOOL, { file_path: '/ws/secrets/a.txt' })).toBeNull()
  })

  it('matches a tool-level deny rule regardless of arguments', () => {
    const engine = engineWithRules([{ ruleStr: TOOL, behavior: 'deny', source: 'userSettings' }])
    expect(findMatchingCatsMcpDenyRule(engine, TOOL, {})).toEqual({ ruleStr: TOOL, source: 'userSettings' })
    expect(findMatchingCatsMcpDenyRule(engine, TOOL, { file_path: '/ws/public/a.txt' })).toEqual({ ruleStr: TOOL, source: 'userSettings' })
    expect(findMatchingCatsMcpDenyRule(engine, 'mcp__ro__other', {})).toBeNull()
  })

  it('matches an argument-scoped deny rule using the real file-like argument fields', () => {
    const engine = engineWithRules([{ ruleStr: 'mcp__ro__echo(**/secrets/**)', behavior: 'deny', source: 'projectSettings' }])
    for (const field of ['file_path', 'TargetFile', 'filePath', 'AbsolutePath', 'path']) {
      expect(findMatchingCatsMcpDenyRule(engine, TOOL, { [field]: '/ws/secrets/a.txt' })).toEqual({
        ruleStr: 'mcp__ro__echo(**/secrets/**)',
        source: 'projectSettings',
      })
    }
    // Windows separators and case are normalized by the shared matcher.
    expect(findMatchingCatsMcpDenyRule(engine, TOOL, { file_path: 'C:\\ws\\secrets\\A.TXT' })).not.toBeNull()
    // Different arguments (or none) do not hit the scoped rule.
    expect(findMatchingCatsMcpDenyRule(engine, TOOL, { file_path: '/ws/public/a.txt' })).toBeNull()
    expect(findMatchingCatsMcpDenyRule(engine, TOOL, {})).toBeNull()
    expect(findMatchingCatsMcpDenyRule(engine, TOOL, { note: 'secrets' })).toBeNull()
  })

  it('only considers deny rules and returns the first matching one', () => {
    expect(findMatchingCatsMcpDenyRule(engineWithRules([{ ruleStr: TOOL, behavior: 'allow', source: 'userSettings' }]), TOOL, {})).toBeNull()
    expect(findMatchingCatsMcpDenyRule(engineWithRules([{ ruleStr: TOOL, behavior: 'ask', source: 'userSettings' }]), TOOL, {})).toBeNull()
    const engine = engineWithRules([
      { ruleStr: TOOL, behavior: 'allow', source: 'userSettings' },
      { ruleStr: TOOL, behavior: 'ask', source: 'userSettings' },
      { ruleStr: TOOL, behavior: 'deny', source: 'session' },
      { ruleStr: '*', behavior: 'deny', source: 'policySettings' },
    ])
    expect(findMatchingCatsMcpDenyRule(engine, TOOL, {})).toEqual({ ruleStr: TOOL, source: 'session' })
  })

  it('tolerates malformed / hostile rule entries without throwing or false-denying', () => {
    const engine = engineWithRules([
      null,
      undefined,
      42,
      'mcp__ro__echo',
      { behavior: 'deny' },
      { behavior: 'deny', ruleStr: 42 },
      { behavior: 'deny', ruleStr: '' },
      { behavior: 'deny', ruleStr: 'mcp__ro__echo([unclosed' },
      { behavior: 'deny', ruleStr: 'mcp__ro__echo(bad)trailing)' },
      { behavior: 'deny', ruleStr: 'mcp__ro__echo(nested(paren))' },
      { behavior: 'deny', ruleStr: 'mcp__ro__OTHER(*)' },
      { get behavior(): string { throw new Error('hostile behavior getter') }, ruleStr: TOOL, source: 'userSettings' },
    ])
    expect(findMatchingCatsMcpDenyRule(engine, TOOL, { file_path: '/ws/secrets/a.txt' })).toBeNull()
  })

  it('treats matcher exceptions (non-string path field) as non-matches', () => {
    const engine = engineWithRules([{ ruleStr: 'mcp__ro__echo(**/secrets/**)', behavior: 'deny', source: 'userSettings' }])
    expect(findMatchingCatsMcpDenyRule(engine, TOOL, { file_path: 123 })).toBeNull()
    expect(findMatchingCatsMcpDenyRule(engine, TOOL, { path: {} })).toBeNull()
  })

  it('keeps denying when a matching deny rule has a throwing source accessor (falls back to undefined)', () => {
    const engine = engineWithRules([
      {
        ruleStr: 'mcp__ro__echo(**/secrets/**)',
        behavior: 'deny',
        get source(): string {
          throw new Error('source unavailable')
        },
      },
    ])
    expect(findMatchingCatsMcpDenyRule(engine, TOOL, { file_path: '/ws/secrets/a.txt' })).toEqual({
      ruleStr: 'mcp__ro__echo(**/secrets/**)',
      source: undefined,
    })
  })

  it('does not swallow getPermissionEngine()/getRules() failures (caller stays fail-closed)', () => {
    const throwingEngine = {
      getPermissionEngine: () => {
        throw new Error('permission engine unavailable')
      },
    } as any
    expect(() => findMatchingCatsMcpDenyRule(throwingEngine, TOOL, {})).toThrow(/permission engine unavailable/)
    const throwingRules = {
      getPermissionEngine: () => ({
        getRules: () => {
          throw new Error('rule table unavailable')
        },
      }),
    } as any
    expect(() => findMatchingCatsMcpDenyRule(throwingRules, TOOL, {})).toThrow(/rule table unavailable/)
  })

  it('documents the parser boundary: MCP command-only args do not hit a specifier rule', () => {
    // matchesPermissionRule only reads args.command for Bash/run_command/bash tool
    // names, and reads file-like fields for every other tool (ruleParser is
    // read-only for this batch). This pins that known boundary explicitly.
    const engine = engineWithRules([{ ruleStr: 'mcp__ro__echo(rm *)', behavior: 'deny', source: 'userSettings' }])
    expect(findMatchingCatsMcpDenyRule(engine, TOOL, { command: 'rm -rf /' })).toBeNull()
    // The same scoped rule does hit when the MCP tool carries a file-like field.
    const pathEngine = engineWithRules([{ ruleStr: 'mcp__ro__echo(**/secrets/**)', behavior: 'deny', source: 'userSettings' }])
    expect(findMatchingCatsMcpDenyRule(pathEngine, TOOL, { file_path: '/ws/secrets/a.txt' })).not.toBeNull()
  })
})