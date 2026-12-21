import { describe, expect, it } from 'bun:test'
import { buildShellEnvironment } from '../src/main/agent/tools/shellEnvironment'

describe('Bash child environment', () => {
  it('filters Codex non-inheritable launch variables case-insensitively', () => {
    const env = buildShellEnvironment(
      {
        PATH: '/bin',
        CODEX_EXEC_SERVER_NOISE_AUTH_TOKEN: 'noise-secret',
        node_repl_auth_token: 'repl-secret',
        OPENAI_API_KEY: 'kept-for-compatibility',
      },
      { PAGER: 'cat' }
    )

    expect(env).toEqual({
      PATH: '/bin',
      OPENAI_API_KEY: 'kept-for-compatibility',
      PAGER: 'cat',
    })
  })

  it('filters an override that attempts to reintroduce a restricted variable', () => {
    const env = buildShellEnvironment({ PATH: '/bin' }, {
      CODEX_GUARDIAN_DECISIONS_API_KEY: 'secret',
      PAGER: 'cat',
    })

    expect(env).toEqual({ PATH: '/bin', PAGER: 'cat' })
  })
})
