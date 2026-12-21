export type SandboxViolationType =
  | 'PATH_OUTSIDE_WORKSPACE'
  | 'SENSITIVE_FILE_PROTECTION'
  | 'DANGEROUS_COMMAND'

export interface SandboxValidationResult {
  passed: boolean
  violation?: SandboxViolationType
  reason?: string
  /** PATH_OUTSIDE_WORKSPACE 的真实越界（可升级放行）标记；空路径/null 字节类不设。 */
  jailEscalable?: boolean
}
