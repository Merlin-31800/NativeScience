import { describe, expect, it } from 'bun:test'
import {
  faviconCandidates,
  faviconMimeType,
  fetchFaviconData,
  isFetchableFaviconUrl,
} from '../../src/main/browser/favicon'

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])

describe('faviconCandidates', () => {
  it('tries the declared icon first, then /favicon.ico', () => {
    expect(faviconCandidates('https://github.com/openai', 'https://github.com/icon.png')).toEqual([
      'https://github.com/icon.png',
      'https://github.com/favicon.ico',
    ])
  })

  it('does not add a fallback for non-http pages and dedupes', () => {
    expect(faviconCandidates('about:blank', undefined)).toEqual([])
    expect(faviconCandidates('https://a.test/x', 'https://a.test/favicon.ico')).toEqual([
      'https://a.test/favicon.ico',
    ])
  })
})

describe('faviconMimeType', () => {
  it('trusts image content types and sniffs common formats', () => {
    expect(faviconMimeType(PNG, 'image/png')).toBe('image/png')
    expect(faviconMimeType(PNG, 'application/octet-stream')).toBe('image/png')
    expect(faviconMimeType(new Uint8Array([0, 0, 1, 0, 16, 16]))).toBe('image/x-icon')
    expect(faviconMimeType(PNG, 'image/svg+xml')).toBe('image/svg+xml')
  })

  it('rejects html error pages', () => {
    const html = new TextEncoder().encode('<!doctype html><title>login</title>')
    expect(faviconMimeType(html, 'text/html')).toBeUndefined()
  })
})

describe('isFetchableFaviconUrl', () => {
  it('allows public http(s) and inline images only', () => {
    expect(isFetchableFaviconUrl('https://github.com/favicon.ico')).toBe(true)
    expect(isFetchableFaviconUrl('data:image/png;base64,AA')).toBe(true)
    expect(isFetchableFaviconUrl('http://localhost/icon.png')).toBe(false)
    expect(isFetchableFaviconUrl('http://127.0.0.1/icon.png')).toBe(false)
    expect(isFetchableFaviconUrl('http://192.168.1.2/icon.png')).toBe(false)
    expect(isFetchableFaviconUrl('http://10.0.0.5/icon.png')).toBe(false)
    expect(isFetchableFaviconUrl('http://169.254.169.254/icon.png')).toBe(false)
    expect(isFetchableFaviconUrl('http://printer.local/icon.png')).toBe(false)
    expect(isFetchableFaviconUrl('file:///C:/icon.png')).toBe(false)
  })
})

describe('fetchFaviconData', () => {
  it('converts an image response to a data URL', async () => {
    const fakeFetch = (async () =>
      new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } })) as unknown as typeof fetch
    const data = await fetchFaviconData('https://a.test/favicon.ico', fakeFetch)
    expect(data?.startsWith('data:image/png;base64,')).toBe(true)
  })

  it('rejects failed, oversized and non-image responses', async () => {
    const notFound = (async () => new Response('no', { status: 404 })) as unknown as typeof fetch
    expect(await fetchFaviconData('https://a.test/favicon.ico', notFound)).toBeUndefined()

    const huge = (async () =>
      new Response(new Uint8Array(300 * 1024), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      })) as unknown as typeof fetch
    expect(await fetchFaviconData('https://a.test/favicon.ico', huge)).toBeUndefined()

    const html = (async () =>
      new Response('<!doctype html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      })) as unknown as typeof fetch
    expect(await fetchFaviconData('https://a.test/favicon.ico', html)).toBeUndefined()
  })

  it('passes through inline data images', async () => {
    expect(await fetchFaviconData('data:image/png;base64,AA')).toBe('data:image/png;base64,AA')
  })

  it('refuses redirects into private networks', async () => {
    const calls: string[] = []
    const fakeFetch = (async (url: string) => {
      calls.push(url)
      return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/icon.png' } })
    }) as unknown as typeof fetch
    expect(await fetchFaviconData('https://a.test/favicon.ico', fakeFetch)).toBeUndefined()
    expect(calls).toHaveLength(1)
  })

  it('honours content-length before reading the body', async () => {
    const fakeFetch = (async () =>
      new Response(PNG, {
        status: 200,
        headers: { 'content-type': 'image/png', 'content-length': String(300 * 1024) },
      })) as unknown as typeof fetch
    expect(await fetchFaviconData('https://a.test/favicon.ico', fakeFetch)).toBeUndefined()
  })
})
