/**
 * Human-readable worked duration.
 * - <1s: "<1s"
 * - 1s..9.9s: one decimal ("1.2s")
 * - 10s..59s: integer seconds ("45s")
 * - 60s..3599s: "1m 57s" (whole minutes as "2m")
 * - >=1h: "1h 5m" (whole hours as "1h")
 */
export function formatWorkedDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return ''
  if (ms < 1000) return '<1s'
  // Round to one decimal first so 9999ms snaps to 10s instead of producing "10.0s".
  const rounded = Math.round(ms / 100) / 10
  if (rounded < 10) return `${rounded.toFixed(1)}s`
  const totalSeconds = Math.round(ms / 1000)
  if (totalSeconds < 60) return `${totalSeconds}s`
  const totalMinutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (totalSeconds < 3600) {
    return seconds === 0 ? `${totalMinutes}m` : `${totalMinutes}m ${seconds}s`
  }
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  return minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`
}

/** Backwards-compatible alias used across chat/group timelines. */
export function formatWorkedMs(ms: number): string {
  return formatWorkedDuration(ms)
}