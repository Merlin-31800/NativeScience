// Shared Cats error formatting + redaction for renderer surfaces.
//
// Every branch (401/409/503/default/non-API/unknown) passes through
// redactFailureMessage before the text is returned, so upstream credential
// fragments can never be rendered verbatim by a caller that adopts this helper.

import { CatsApiError } from '../../services/catsApi'
import type { CatsTextFn } from '../../i18n/cats'
import { redactFailureMessage } from './redact'

type CatsTextKey = Parameters<CatsTextFn>[0]

interface CatsErrorLike {
  status: number
  code: string
  message: string
}

function asCatsErrorLike(err: unknown): CatsErrorLike | null {
  if (err instanceof CatsApiError) {
    return { status: err.status, code: err.code, message: err.message }
  }
  if (err && typeof err === 'object') {
    const candidate = err as { status?: unknown; code?: unknown; message?: unknown }
    if (
      typeof candidate.status === 'number' &&
      Number.isFinite(candidate.status) &&
      typeof candidate.message === 'string'
    ) {
      return {
        status: candidate.status,
        code: typeof candidate.code === 'string' && candidate.code.length > 0 ? candidate.code : 'unknown',
        message: candidate.message,
      }
    }
  }
  return null
}

function translate(
  t: CatsTextFn | undefined,
  key: CatsTextKey,
  vars?: Record<string, string | number>
): string {
  if (typeof t === 'function') return t(key, vars)
  let text: string = key
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      text = text.split(`{${k}}`).join(String(v))
    }
  }
  return text
}

function formatDetail(
  t: CatsTextFn | undefined,
  key: CatsTextKey,
  detail: string
): string {
  const safeDetail = redactFailureMessage(detail)
  return redactFailureMessage(translate(t, key, { detail: safeDetail }))
}

export function formatCatsError(err: unknown, t?: CatsTextFn): string {
  const catsError = asCatsErrorLike(err)
  if (catsError) {
    if (catsError.status === 401) {
      return redactFailureMessage(translate(t, 'Cats session expired. Please refresh.'))
    }
    if (catsError.status === 503) {
      return formatDetail(t, 'Cats service unavailable (HTTP 503). {detail}', catsError.message)
    }
    if (catsError.status === 409) {
      return formatDetail(t, 'Configuration conflict (409). {detail}', catsError.message)
    }
    return redactFailureMessage(`${catsError.code}: ${catsError.message} (HTTP ${catsError.status})`)
  }

  const raw =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
        ? err
        : translate(t, 'Unknown error')
  return redactFailureMessage(raw)
}