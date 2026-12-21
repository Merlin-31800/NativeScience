// GenOffice Docs (Apache-2.0), Copyright 2026 Mainfunc, Inc.
// Native Science, 2026-12-19 DW-001: scoped authorization and atomic editing.
import { z } from 'zod'
import type { AgentTool, ToolContext } from './ToolRegistry'
import type { ILLMProvider } from '../providers/LLMProvider'
import { AGENT_TOOLS } from '../../../renderer/src/components/word/ai/tools'
import { schemaWithFilePath, runRegistered } from './wordTools'

/**
 * R8-D: the async/cloud tail of the GenOffice Word catalog.
 *
 * - docx_image_search: text→image lookup (DuckDuckGo free backend, optional
 *   Serper key via SERPER_API_KEY), GenOffice output shape;
 * - docx_generate_image: no image-generation provider is wired in this app —
 *   registered with an honest unavailable error (GenOffice hides the tool in
 *   the same situation; a description note keeps the model from promising it);
 * - docx_write_document: only a verified live UI may generate or land a draft.
 */

// ---- image search backend (focused port of GenOffice packages/ai-search) ----

export interface ImageSearchResult {
  title: string
  imageUrl: string
  sourceUrl: string
  source: string
  width?: number
  height?: number
}

const BROWSER_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
  'Accept-Language': 'en-US,en;q=0.9',
}

const COPYRIGHT_HOSTS = ['gettyimages', 'shutterstock', 'istockphoto', 'alamy', 'dreamstime', 'corbis']
const SECOND_LEVEL_SUFFIXES = new Set(['co', 'com', 'org', 'net', 'ac', 'gov', 'edu'])

function safeHost(url: unknown): string {
  try {
    return new URL(String(url)).hostname
  } catch {
    return ''
  }
}

function isCopyrightHost(imageUrl: string): boolean {
  const host = safeHost(imageUrl).toLowerCase()
  // Match a stock domain (including country-specific suffixes), not an unrelated substring.
  const labels = host.split('.')
  const second = labels.at(-2) ?? ''
  const name = labels.at(-1)?.length === 2 && SECOND_LEVEL_SUFFIXES.has(second)
    ? labels.at(-3) ?? second
    : second
  return COPYRIGHT_HOSTS.some((c) => name === c || host === c || host.endsWith('.' + c))
}

// GenOffice ai-search 0688a850 applies this after taking the provider's result limit.
function usableImage(image: ImageSearchResult): boolean {
  return (image.width ?? Infinity) >= 200 && (image.height ?? Infinity) >= 200
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit & { timeoutMs?: number } = {},
): Promise<Response> {
  const { timeoutMs, signal, ...options } = init
  signal?.throwIfAborted()
  // Keep cancellation active through both headers and the response body.
  const timeout = AbortSignal.timeout(timeoutMs ?? 15000)
  return fetch(url, {
    ...options,
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  })
}

async function serperImageSearch(key: string, query: string, maxResults: number, signal?: AbortSignal) {
  const resp = await fetchWithTimeout('https://google.serper.dev/images', {
    method: 'POST',
    signal,
    headers: { 'X-API-KEY': key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ q: query, num: Math.min(maxResults, 10), gl: 'us', hl: 'en' }),
  })
  if (!resp.ok) return null
  const data = (await resp.json()) as { images?: Array<Record<string, unknown>> }
  const out: ImageSearchResult[] = []
  for (const img of Array.isArray(data?.images) ? data.images : []) {
    if (!img || typeof img !== 'object') continue
    const imageUrl = String(img.imageUrl ?? img.original ?? '')
    if (!imageUrl || isCopyrightHost(imageUrl)) continue
    const entry: ImageSearchResult = {
      title: String(img.title ?? ''),
      imageUrl,
      sourceUrl: String(img.link ?? ''),
      source: String(img.source ?? safeHost(img.link)),
    }
    if (typeof img.imageWidth === 'number') entry.width = img.imageWidth
    if (typeof img.imageHeight === 'number') entry.height = img.imageHeight
    out.push(entry)
    if (out.length >= maxResults) break
  }
  return out.filter(usableImage)
}

/** DuckDuckGo i.js needs a vqd token, so it takes two steps (GenOffice recipe). */
async function duckImageSearch(query: string, maxResults: number, signal?: AbortSignal): Promise<ImageSearchResult[]> {
  const tokenResp = await fetchWithTimeout(`https://duckduckgo.com/?q=${encodeURIComponent(query)}`, {
    signal,
    headers: BROWSER_HEADERS,
    timeoutMs: 5000,
  })
  if (!tokenResp.ok) throw new Error(`http ${tokenResp.status}`)
  const vqd = /vqd=["']?([\d-]+)["']?/.exec(await tokenResp.text())?.[1]
  if (!vqd) throw new Error('no vqd token')
  const resp = await fetchWithTimeout(
    `https://duckduckgo.com/i.js?l=us-en&o=json&q=${encodeURIComponent(query)}&vqd=${vqd}`,
    { signal, timeoutMs: 5000, headers: { ...BROWSER_HEADERS, Referer: 'https://duckduckgo.com/' } },
  )
  if (!resp.ok) throw new Error(`http ${resp.status}`)
  const data = (await resp.json()) as { results?: Array<Record<string, unknown>> }
  const out: ImageSearchResult[] = []
  if (!Array.isArray(data?.results)) throw new Error('invalid image search response')
  for (const img of data.results) {
    if (!img || typeof img !== 'object') continue
    const imageUrl = String(img.image ?? '')
    if (!imageUrl || isCopyrightHost(imageUrl)) continue
    const entry: ImageSearchResult = {
      title: String(img.title ?? ''),
      imageUrl,
      sourceUrl: String(img.url ?? ''),
      source: safeHost(img.url),
    }
    if (typeof img.width === 'number') entry.width = img.width
    if (typeof img.height === 'number') entry.height = img.height
    out.push(entry)
    if (out.length >= maxResults) break
  }
  return out.filter(usableImage)
}

export async function imageSearch(
  query: string,
  maxResults = 8,
  signal?: AbortSignal,
): Promise<{ images: ImageSearchResult[]; method: string; error?: string }> {
  signal?.throwIfAborted()
  query = query.slice(0, 500)
  maxResults = Number.isFinite(maxResults) ? Math.min(20, Math.max(1, Math.floor(maxResults))) : 8
  const key = process.env.SERPER_API_KEY
  if (key) {
    try {
      const images = await serperImageSearch(key, query, maxResults, signal)
      signal?.throwIfAborted()
      if (images && images.length) return { images, method: 'serper' }
    } catch {
      // Do not submit the query to a second service after cancellation.
      signal?.throwIfAborted()
    }
  }
  try {
    const images = await duckImageSearch(query, maxResults, signal)
    signal?.throwIfAborted()
    return { images, method: 'duckduckgo' }
  } catch (err) {
    signal?.throwIfAborted()
    // an unreachable backend must not read as an empty gallery
    return { images: [], method: 'error', error: `duckduckgo: ${String(err)}` }
  }
}

// ---- tools ----

function catalogSchema(name: string): Record<string, unknown> {
  const def = AGENT_TOOLS.find((t) => t.name === name)
  if (!def) throw new Error(`wordCloudTools: no AGENT_TOOLS entry named ${name}`)
  return def.inputSchema
}

export const docxImageSearchTool: AgentTool = {
  name: 'docx_image_search',
  description:
    catalogDescription('image_search') +
    ' [Backends: DuckDuckGo (free), or Serper when SERPER_API_KEY is set. Requires user-edited and approved search terms.]',
  parameters: z.object({ query: z.string(), maxResults: z.number().optional() }).passthrough(),
  parametersJsonSchema: catalogSchema('image_search'),
  // A read-only dispatch still transmits the query. Ask on every call and
  // keep the execution guard below for direct calls and unedited approvals.
  requiresUserInteraction: true,
  checkPermissions: async (args, context) => {
    if (!context.sessionId?.trim() || !context.toolCallId?.trim())
      return { behavior: 'deny', message: 'GRANT_DENIED' }
    if (typeof args.query !== 'string' || !args.query.trim())
      return { behavior: 'deny', message: 'query must not be empty' }
    // Do not allow command-shaped extras to trigger the shell approval cache.
    if (Object.keys(args).some((key) => key !== 'query' && key !== 'maxResults'))
      return { behavior: 'deny', message: 'unexpected image search argument' }
    return { behavior: 'ask' }
  },
  isReadOnly: () => true,
  isConcurrencySafe: () => true,
  execute: async (args, context) => {
    const query = String(args.query ?? '').trim()
    if (!query) throw new Error('query must not be empty')
    if (context.userModified !== true || !context.sessionId?.trim() || context.signal?.aborted)
      throw new Error('GRANT_DENIED')
    const r = await imageSearch(query, Number(args.maxResults) || 8, context.signal)
    context.signal?.throwIfAborted()
    if (r.method === 'error') {
      throw new Error(`image search failed (service error, not an empty result — you may retry): ${r.error}`)
    }
    const lines = r.images.map(
      (im, i) =>
        `${i + 1}. ${im.title || '(untitled)'} [${im.width ?? '?'}x${im.height ?? '?'}]\n   ${im.imageUrl}`,
    )
    return lines.join('\n') || '(no images)'
  },
}

export const docxGenerateImageTool: AgentTool = {
  name: 'docx_generate_image',
  description:
    catalogDescription('generate_image') +
    ' [NOT AVAILABLE in this build: no image-generation provider is configured. ' +
    'Do not call or promise it. Do not substitute a network search without separate user consent.]',
  parameters: z.object({ prompt: z.string() }).passthrough(),
  parametersJsonSchema: catalogSchema('generate_image'),
  isReadOnly: () => true,
  execute: async (args, context) => {
    if (context.signal?.aborted) throw new Error('CANCELED')
    if (!String(args.prompt ?? '').trim()) throw new Error('prompt must not be empty')
    throw new Error(
      'docx_generate_image is not available in this build (no image-generation provider configured). ' +
        'No image was inserted. Do not substitute a search without separate user consent.',
    )
  },
}

function catalogDescription(name: string): string {
  const def = AGENT_TOOLS.find((t) => t.name === name)
  return def ? String(def.description) : ''
}

export interface WriteDocumentDeps {
  getProvider: () => ILLMProvider | null
  /** headless session plumbing, injected to avoid a circular import with wordTools */
  openSession: (fullPath: string, workspaceRoot: string) => Promise<{ doc: any; save: () => Promise<void> }>
  writeGenerated: (
    doc: any,
    html: string,
    position: { kind: 'whole' } | { kind: 'after'; index: number },
  ) => number | Promise<number>
}

export function createDocxWriteDocumentTool(_deps: WriteDocumentDeps): AgentTool {
  return {
    name: 'docx_write_document',
    description:
      catalogDescription('write_document') +
      ' [Requires a live authorized insertion point or explicit whole-document grant.]',
    parameters: z
      .object({
        filePath: z.string(),
        plan: z.string(),
        title: z.string().optional(),
        context: z.string().optional(),
        afterBlockIndex: z.number().optional(),
        replaceDocument: z.boolean().optional(),
      })
      .passthrough(),
    parametersJsonSchema: schemaWithFilePath(catalogSchema('write_document'), false),
    isReadOnly: () => false,
    isConcurrencySafe: () => false,
    execute: async (args, context: ToolContext) => runRegistered('write_document',args,context)
  } as AgentTool
}
