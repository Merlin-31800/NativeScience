// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import {
  browserSiteLabel,
  resolveBrowserAddress,
} from '../../src/renderer/src/workspace/pane-content/browserAddress'

describe('resolveBrowserAddress', () => {
  it('resolves common bare site names to their websites', () => {
    expect(resolveBrowserAddress('google')).toBe('https://google.com')
    expect(resolveBrowserAddress('baidu')).toBe('https://baidu.com')
    expect(resolveBrowserAddress('github')).toBe('https://github.com')
  })

  it('keeps explicit URLs and adds https to dotted hosts', () => {
    expect(resolveBrowserAddress('https://example.com/a')).toBe('https://example.com/a')
    expect(resolveBrowserAddress('github.com/openai')).toBe('https://github.com/openai')
  })

  it('uses http for localhost and IPv4 hosts', () => {
    expect(resolveBrowserAddress('localhost:3000')).toBe('http://localhost:3000')
    expect(resolveBrowserAddress('127.0.0.1:8080')).toBe('http://127.0.0.1:8080')
  })

  it('falls back to search for words and phrases that are not hosts', () => {
    expect(resolveBrowserAddress('hello world')).toContain('bing.com/search?q=hello%20world')
    expect(resolveBrowserAddress('今天天气')).toContain('bing.com/search?q=')
    expect(resolveBrowserAddress('')).toBe('about:blank')
  })
})

describe('browserSiteLabel', () => {
  it('prefers the site name from the URL', () => {
    expect(browserSiteLabel('https://cn.bing.com/')).toBe('bing')
    expect(browserSiteLabel('https://www.github.com/openai')).toBe('github')
    expect(browserSiteLabel('https://google/')).toBe('google')
  })

  it('falls back to the page title, then a new-tab label', () => {
    expect(browserSiteLabel('chrome-error://chromewebdata/', 'google')).toBe('google')
    expect(browserSiteLabel(undefined, undefined)).toBe('新网页')
  })
})
