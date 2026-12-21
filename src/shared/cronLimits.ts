/**
 * 自动化任务级执行限制的边界与钳制（Batch 2）。
 * shared：渲染层表单与 host 装配共用同一份实现，避免双处漂移。
 */

export const CRON_DEFAULT_MAX_TURNS = 25
export const CRON_MAX_TURNS_BOUNDS: Readonly<[number, number]> = [1, 100]
export const CRON_TIMEOUT_MS_BOUNDS: Readonly<[number, number]> = [10_000, 7_200_000]
/** 一次性/有限次任务（AUTO-001）：maxRuns 执行次数上限；上限 1000 与历史裁剪（每任务 100 条 run）量级匹配 */
export const CRON_MAX_RUNS_BOUNDS: Readonly<[number, number]> = [1, 1000]

/** 连续失败计数与自动暂停(OpenClaw 语义):ok 归零,失败 +1,达阈值置 paused。 */
export const FAIL_STREAK_PAUSE_THRESHOLD = 5

/** 非法/缺省 → undefined（回落引擎默认 25）；越界 → 钳入界内 */
export function clampMaxTurns(v: unknown): number | undefined {
  const n = typeof v === 'string' ? Number(v) : v
  // 空串/0/负数/非数值都视为「未设置」，回落默认而非钳到下界
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return undefined
  const [lo, hi] = CRON_MAX_TURNS_BOUNDS
  return Math.min(hi, Math.max(lo, Math.floor(n)))
}

/** 非法/缺省 → undefined（不限时，既有行为）；越界 → 钳入界内 */
export function clampTimeoutMs(v: unknown): number | undefined {
  const n = typeof v === 'string' ? Number(v) : v
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return undefined
  const [lo, hi] = CRON_TIMEOUT_MS_BOUNDS
  return Math.min(hi, Math.max(lo, Math.round(n)))
}

/** 非法/缺省 → undefined（无限循环，既有行为）；越界 → 钳入界内 */
export function clampMaxRuns(v: unknown): number | undefined {
  const n = typeof v === 'string' ? Number(v) : v
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return undefined
  const [lo, hi] = CRON_MAX_RUNS_BOUNDS
  return Math.min(hi, Math.max(lo, Math.round(n)))
}
