import { Fragment, useEffect, useMemo, useState, type CSSProperties, type ReactNode } from 'react'
import type { HighlightStyle, HighlightToken } from '@getpaseo/highlight'
import type { DiffHunk } from '@shared/gitDiffRows'
import './SourceSyntax.css'

type Engine = typeof import('@getpaseo/highlight')
type Job<T> = (engine: Engine, signal: AbortSignal) => Promise<T | null>

// Parsing yields to the renderer. Bound the DOM separately, including the two
// copies of a context line in split mode. The textarea always holds the full file.
const maxChars = 256 * 1024
const maxLines = 5000
const maxLineLength = 4096
const maxTokens = 12000
const yieldToEventLoop = () => new Promise<void>(resolve => setTimeout(resolve, 0))

function useSyntax<T>(job: Job<T> | null) {
  const [result, setResult] = useState<{ job: Job<T>; value: T }>()
  useEffect(() => {
    if (!job) return
    const controller = new AbortController()
    const { signal } = controller
    void import('@getpaseo/highlight').then(async engine => {
      if (signal.aborted) return
      const value = await job(engine, signal)
      if (!signal.aborted && value !== null) setResult({ job, value })
    }).catch(() => {
      // A missing language chunk or parser error must not block editing or review.
    })
    return () => controller.abort()
  }, [job])
  // Never paint even one frame of the old draft over a newly typed value.
  return result && result.job === job ? result.value : null
}

function renderLine(tokens: HighlightToken[], engine: Engine) {
  return tokens.map(({ text, style }, i) => {
    if (!style) return text
    // The Markdown grammar can combine roles (for example "heading meta").
    const role = style.split(' ', 1)[0] as HighlightStyle
    const colors = {
      '--syntax-light': engine.lightHighlightColors[role],
      '--syntax-dark': engine.darkHighlightColors[role]
    } as CSSProperties
    return <span key={i} data-syntax={role} style={colors}>{text}</span>
  })
}

export function useSourceSyntax(path: string, source: string) {
  const job = useMemo<Job<ReactNode> | null>(() => {
    if (!source || source.length > maxChars) return null
    const lines = source.split('\n', maxLines + 1)
    if (lines.length > maxLines || lines.some(line => line.length > maxLineLength)) return null
    return async (engine, signal) => {
      if (!engine.isLanguageSupported(path)) return null
      const tokens = await engine.highlightCodeWithBudget(source, path, { signal, yieldToEventLoop })
      if (!tokens || signal.aborted || tokens.reduce((sum, row) => sum + row.length, 0) > maxTokens) return null
      return tokens.map((row, i) => <Fragment key={i}>{i > 0 && '\n'}{renderLine(row, engine)}</Fragment>)
    }
  }, [source, path])
  return useSyntax(job)
}

type DiffSyntax = Record<'old' | 'next', Map<number, ReactNode>>

export function useDiffSyntax(hunks: DiffHunk[], path: string, oldPath = path) {
  const job = useMemo<Job<DiffSyntax> | null>(() => {
    if (!hunks.length) return null
    return async (engine, signal) => {
      const painted: DiffSyntax = { old: new Map(), next: new Map() }
      let remaining = maxTokens
      let start = performance.now()
      // A deletion may start a multiline comment or a rename may change
      // language. Parse each side independently and reset across hunk gaps.
      for (const side of ['old', 'next'] as const) {
        const filename = side === 'old' ? oldPath : path
        if (!engine.isLanguageSupported(filename)) continue
        for (const hunk of hunks) {
          if (signal.aborted) return null
          const rows = hunk.lines.filter(line => line[side] !== undefined)
          if (!rows.length || rows.some(line => line.text.length > maxLineLength)) continue
          const code = rows.map(line => line.text).join('\n')
          const tokens = await engine.highlightCodeWithBudget(code, filename, { signal, yieldToEventLoop })
          if (!tokens || signal.aborted) return null
          for (const [i, row] of tokens.entries()) {
            remaining -= row.length
            if (remaining < 0) return null
            painted[side].set(rows[i].index, renderLine(row, engine))
          }
          // Small hunks may individually finish before the parser's yield point.
          if (performance.now() - start >= 4) {
            await yieldToEventLoop()
            start = performance.now()
          }
        }
      }
      return painted
    }
  }, [hunks, path, oldPath])
  return useSyntax(job)
}
