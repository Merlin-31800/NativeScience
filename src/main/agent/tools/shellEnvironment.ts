const CODEX_NON_INHERITABLE_ENV_VARS = new Set([
  'CODEX_EXEC_SERVER_NOISE_AUTH_TOKEN',
  'NODE_REPL_AUTH_TOKEN',
  'CODEX_GUARDIAN_DECISIONS_API_KEY',
  'OPENAI_FEDERATION_RULE_ID',
  'OPENAI_IDENTITY_TOKEN_FILE',
  'OPENAI_WORKLOAD_IDENTITY_CONTEXT',
])

/** Build the child environment while filtering Codex's non-inheritable launch context. */
export function buildShellEnvironment(
  baseEnv: NodeJS.ProcessEnv = process.env,
  overrides: Record<string, string | undefined> = {}
): Record<string, string> {
  const merged: NodeJS.ProcessEnv = { ...baseEnv, ...overrides }
  const env: Record<string, string> = {}
  for (const [name, value] of Object.entries(merged)) {
    if (value !== undefined && !CODEX_NON_INHERITABLE_ENV_VARS.has(name.toUpperCase())) {
      env[name] = value
    }
  }
  return env
}
