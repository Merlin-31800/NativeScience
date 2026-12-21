import { z } from 'zod'
import type { AgentTool, ToolContext } from './ToolRegistry'
import type { ILLMProvider } from '../providers/LLMProvider'
import { buildDocWriterRequest, extractFragment } from '../../../renderer/src/components/word/ai/doc-writer'
import { AGENT_TOOLS } from '../../../renderer/src/components/word/ai/tools'
import { schemaWithFilePath, resolveDocxPath } from './wordTools'
import { withDocumentExecution } from '../runtime/desktopCapabilities'

/**
 * R8-D: the async/cloud tail of the GenOffice Word catalog.
 *
 * - docx_image_search: text→image lookup (DuckDuckGo free backend, optional
 *   Serper key via SERPER_API_KEY), GenOffice output shape;
 * - docx_generate_image: no image-generation provider is wired in this app —
 *   registered with an honest unavailable error (GenOffice hides the tool in
 *   the same situation; a description note keeps the model from promising it);
 * - docx_write_document: single-shot headless writer — the GenOffice writer
 *   prompt and fragment extraction are the renderer's own (doc-writer.ts),
 *   the model call goes through the engine's provider, and the fragment lands
 *   through the same block primitives the insert tools use. The live-canvas
 *   streaming variant (user watches the draft) stays with the in-app panel.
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

const COPYRIGHT_HOSTS = ['gettyimages', 'shutterstock', 'istockphoto', 'alamy', 'dreamstime']

function safeHost(url: unknown): string {
  try {
    return new URL(String(url)).hostname.replace(/^www\./, '')
  } catch {
    return ''
  }
}

function isCopyrightHost(imageUrl: string): boolean {
  const host = safeHost(imageUrl).toLowerCase()
  return COPYRIGHT_HOSTS.some((c) => host.includes(c))
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit & { timeoutMs?: number } = {},
): Promise<Response> {
  const controller = new AbortController()
  const t = setTimeout(() => controller.abort(), init.timeoutMs ?? 15000)
  try {
    return await fetch(url, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(t)
  }
}

async function serperImageSearch(key: string, query: string, maxResults: number) {
  const resp = await fetchWithTimeout('https://google.serper.dev/images', {
    method: 'POST',
    headers: { 'X-API-KEY': key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ q: query, num: Math.min(maxResults, 10), gl: 'us', hl: 'en' }),
  })
  if (!resp.ok) return null
  const data = (await resp.json()) as { images?: Array<Record<string, unknown>> }
  const out: ImageSearchResult[] = []
  for (const img of data.images ?? []) {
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
  return out
}

/** DuckDuckGo i.js needs a vqd token, so it takes two steps (GenOffice recipe). */
async function duckImageSearch(query: string, maxResults: number): Promise<ImageSearchResult[]> {
  const tokenResp = await fetchWithTimeout(`https://duckduckgo.com/?q=${encodeURIComponent(query)}`, {
    headers: BROWSER_HEADERS,
  })
  if (!tokenResp.ok) throw new Error(`http ${tokenResp.status}`)
  const vqd = /vqd=["']?([\d-]+)["']?/.exec(await tokenResp.text())?.[1]
  if (!vqd) throw new Error('no vqd token')
  const resp = await fetchWithTimeout(
    `https://duckduckgo.com/i.js?l=us-en&o=json&q=${encodeURIComponent(query)}&vqd=${vqd}`,
    { headers: { ...BROWSER_HEADERS, Referer: 'https://duckduckgo.com/' } },
  )
  if (!resp.ok) throw new Error(`http ${resp.status}`)
  const data = (await resp.json()) as { results?: Array<Record<string, unknown>> }
  const out: ImageSearchResult[] = []
  for (const img of (data.results ?? []).slice(0, maxResults)) {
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
  }
  return out
}

export async function imageSearch(
  query: string,
  maxResults = 8,
): Promise<{ images: ImageSearchResult[]; method: string; error?: string }> {
  const key = process.env.SERPER_API_KEY
  if (key) {
    try {
      const images = await serperImageSearch(key, query, maxResults)
      if (images && images.length) return { images, method: 'serper' }
    } catch {
      /* fall back to DuckDuckGo */
    }
  }
  try {
    const images = await duckImageSearch(query, maxResults)
    return images.length
      ? { images, method: 'duckduckgo' }
      : { images: [], method: 'error', error: 'duckduckgo returned no image results' }
  } catch (err) {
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
    ' [Backends: DuckDuckGo (free), or Serper when SERPER_API_KEY is set.]',
  parameters: z.object({ query: z.string(), maxResults: z.number().optional() }).passthrough(),
  parametersJsonSchema: catalogSchema('image_search'),
  isReadOnly: () => true,
  isConcurrencySafe: () => true,
  execute: async (args) => {
    const query = String(args.query ?? '').trim()
    if (!query) throw new Error('query must not be empty')
    const r = await imageSearch(query, Number(args.maxResults) || 8)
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
    'Do not call or promise it; use docx_image_search for imagery.]',
  parameters: z.object({ prompt: z.string() }).passthrough(),
  parametersJsonSchema: catalogSchema('generate_image'),
  isReadOnly: () => true,
  execute: async () => {
    throw new Error(
      'docx_generate_image is not available in this build (no image-generation provider configured); ' +
        'use docx_image_search and docx_insert_image instead',
    )
  },
}

function catalogDescription(name: string): string {
  const def = AGENT_TOOLS.find((t) => t.name === name)
  return def ? String(def.description) : ''
}

const LANG_DIRECTIVE_ZH =
  '\n\n用与用户消息相同的语言回复；无法判断用户消息的语言时，用简体中文回复。'

/** single-shot completion via the engine's provider (no tools, plain text reply) */
async function oneShotCompletion(
  provider: ILLMProvider,
  system: string,
  user: string,
  signal?: AbortSignal,
): Promise<string> {
  const r = await provider.chatStream(
    [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
    [],
    () => {},
    signal,
  )
  return r.fullContent ?? ''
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

export function createDocxWriteDocumentTool(deps: WriteDocumentDeps): AgentTool {
  return {
    name: 'docx_write_document',
    description:
      catalogDescription('write_document') +
      ' [Headless single-shot variant: the fragment is generated in one model call and then landed; ' +
      'the user does not watch a live draft. Requires the engine provider.]',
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
    execute: async (args, context: ToolContext) => {
      const provider = deps.getProvider()
      if (!provider) throw new Error('docx_write_document: no language-model provider is available')
      const filePath = String(args.filePath ?? '')
      if (!filePath) throw new Error('docx_write_document: filePath is required')
      const plan = String(args.plan ?? '').trim()
      if (!plan) throw new Error('plan must not be empty')
      const fullPath = resolveDocxPath(filePath, context.workspaceRoot)
      return withDocumentExecution(fullPath, async () => {
      const { system, user } = buildDocWriterRequest(
        {
          plan,
          title: args.title === undefined ? undefined : String(args.title),
          context: args.context === undefined ? undefined : String(args.context),
          instruction: '',
        },
        LANG_DIRECTIVE_ZH,
      )
      const raw = await oneShotCompletion(provider, system, user, context.signal)
      const html = extractFragment(raw)
      if (!html) {
        throw new Error(
          'The writer produced no content; the document is unchanged. Tell the user briefly and offer to try again.',
        )
      }
      const session = await deps.openSession(fullPath, context.workspaceRoot)
      const replace = args.replaceDocument === true || args.afterBlockIndex === undefined
      const blocks = await deps.writeGenerated(
        session.doc,
        html,
        replace
          ? { kind: 'whole' }
          : { kind: 'after', index: Number(args.afterBlockIndex) },
      )
      try {
        await session.save()
      } catch (error) {
        throw new Error(`Document was modified but saving could not be confirmed: ${error instanceof Error ? error.message : String(error)}`)
      }
      return `Content written by the system (${blocks} block(s)). Block indexes have changed; use docx_get_context if needed.\nReply with one or two sentences describing what was written; do not paste the content.`
      }, context.signal)
    },
  } as AgentTool
}
