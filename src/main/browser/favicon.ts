const MAX_FAVICON_BYTES = 256 * 1024
const CHROME_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'

export function faviconCandidates(pageUrl: string, iconUrl?: string): string[] {
  const urls: string[] = []
  if (iconUrl) urls.push(iconUrl)
  try {
    const parsed = new URL(pageUrl)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      urls.push(new URL('/favicon.ico', parsed).href)
    }
  } catch {
    // not an http(s) page; only the page-declared icon can apply
  }
  return [...new Set(urls)]
}

/**
 * The icon URL comes from the page, so the main-process fetch must not be a
 * way to probe localhost or private networks.
 */
export function isFetchableFaviconUrl(value: string): boolean {
  if (value.startsWith('data:image/')) return true
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return false
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (!host || host.includes(':')) return false
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return false
  }
  if (host === '0.0.0.0' || /^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host)) return false
  if (/^169\.254\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host)) return false
  return true
}

/** Trust the server's image MIME, otherwise sniff the common favicon formats. */
export function faviconMimeType(data: Uint8Array, contentType?: string | null): string | undefined {
  const type = (contentType ?? '').split(';')[0].trim().toLowerCase()
  if (type.startsWith('image/')) return type
  if (data.length >= 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) {
    return 'image/png'
  }
  if (data.length >= 4 && data[0] === 0 && data[1] === 0 && data[2] === 1 && data[3] === 0) {
    return 'image/x-icon'
  }
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return 'image/jpeg'
  }
  if (data.length >= 4 && String.fromCharCode(data[0], data[1], data[2], data[3]) === 'GIF8') {
    return 'image/gif'
  }
  return undefined
}

async function readCapped(response: Response): Promise<Uint8Array | undefined> {
  const length = Number(response.headers.get('content-length') ?? 0)
  if (length > MAX_FAVICON_BYTES) return undefined
  const body = response.body
  if (!body) return undefined
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value) continue
    total += value.length
    if (total > MAX_FAVICON_BYTES) {
      await reader.cancel()
      return undefined
    }
    chunks.push(value)
  }
  if (total === 0) return undefined
  const data = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    data.set(chunk, offset)
    offset += chunk.length
  }
  return data
}

export async function fetchFaviconData(
  url: string,
  fetchImpl: typeof fetch = fetch
): Promise<string | undefined> {
  if (url.startsWith('data:image/')) return url.length <= 400_000 ? url : undefined

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 4000)
  try {
    let current = url
    for (let redirects = 0; redirects <= 3; redirects++) {
      if (!isFetchableFaviconUrl(current)) return undefined
      const response = await fetchImpl(current, {
        signal: controller.signal,
        redirect: 'manual',
        headers: { accept: 'image/*', 'user-agent': CHROME_UA },
      })
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location')
        if (!location) return undefined
        current = new URL(location, current).href
        continue
      }
      if (!response.ok) return undefined
      const data = await readCapped(response)
      if (!data) return undefined
      const mime = faviconMimeType(data, response.headers.get('content-type'))
      if (!mime) return undefined
      return `data:${mime};base64,${Buffer.from(data).toString('base64')}`
    }
    return undefined
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}
