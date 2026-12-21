// GenOffice Docs (Apache-2.0), Copyright 2026 Mainfunc, Inc.
// Native Science DW-001. DuckDuckGo fallback and text output adapted from
// packages/ai-search/src/index.ts and apps/docs/src/renderer/ai/tools.ts.
import { z } from 'zod'
import type { AgentTool } from './ToolRegistry'
import { webSearchTool } from './coreTools'

const searchInput = z.object({
  query: z.string().trim().min(1, 'query must not be empty').max(500),
  maxResults: z.number().int().positive().max(15).default(6),
}).strict()

function searchResults(html: string, max: number) {
  const lines: string[] = []
  const links = /<a\b[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi
  for (const match of html.matchAll(links)) {
    const title = match[2].replace(/<[^>]+>/g, '').replace(/&quot;/g, '"')
      .replace(/&#x27;|&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&').trim()
    const redirect = /[?&]uddg=([^&]+)/.exec(match[1])
    let url: string
    try {
      url = redirect ? decodeURIComponent(redirect[1]) : match[1]
      if (!title || /[\x00-\x20]/.test(url) || !/^https?:\/\//i.test(url)) continue
      const target = new URL(url)
      if (target.username || target.password) continue
    } catch {
      continue
    }
    // The pinned DDG fallback supplies an empty snippet, even on a hit.
    lines.push(`${lines.length + 1}. ${title}\n   ${url}\n   `)
    if (lines.length >= max) break
  }
  if (lines.length) return lines.join('\n')
  if (/class="[^"]*\bno-results\b[^"]*"/i.test(html)) return '(no results)'
  throw new Error('web search failed (service error, unrecognized results page)')
}

/**
 * Only install in a dedicated, interactive Docs registry in place of WebSearch.
 * The existing selection-only turn must still reject all three search names.
 * A bare approval can be generated automatically. Require keyword confirmation
 * through the existing updatedInput flow, as for docx_image_search.
 */
export const docsWebSearchTool: AgentTool = {
  ...webSearchTool,
  description: 'Send only the confirmed search keywords to DuckDuckGo. Returns ranked links and titles (no snippets). Set maxResults to limit results, default 6. Cite sources used.',
  parameters: searchInput,
  requiresUserInteraction: true,
  isConcurrencySafe: () => false,
  checkPermissions: async args => searchInput.safeParse(args).success
    ? { behavior: 'ask' }
    : { behavior: 'deny', message: 'Invalid Docs search parameters' },
  execute: async (args, context) => {
    const { query, maxResults } = searchInput.parse(args)
    if (!context.userModified || !context.sessionId?.trim() || !context.toolCallId?.trim() ||
        (context.getPermissionMode?.() ?? context.permissionMode) === 'bypass')
      throw new Error('GRANT_DENIED')
    context.signal?.throwIfAborted()
    const timeout = AbortSignal.timeout(5000)
    const signal = context.signal ? AbortSignal.any([timeout, context.signal]) : timeout
    let html: string
    try {
      const response = await fetch('https://html.duckduckgo.com/html/', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': 'Mozilla/5.0 (compatible; NexusAgent/0.1)',
        },
        body: new URLSearchParams({ q: query }).toString(),
        redirect: 'error',
        signal,
      })
      if (!response.ok) throw new Error('search unavailable')
      html = await response.text()
      signal.throwIfAborted()
    } catch {
      context.signal?.throwIfAborted()
      throw new Error('web search failed (service error, not an empty result — you may retry)')
    }
    return searchResults(html, maxResults)
  },
}
