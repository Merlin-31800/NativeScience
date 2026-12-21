const HAS_SCHEME = /^(https?|about|chrome):/i
const HOST_WITH_TLD = /^[^\s/?#]+\.[^\s/?#]+/
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#]|$)/i
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?(?:[/?#]|$)/
const SINGLE_LABEL = /^[a-z0-9-]+$/i
const SEARCH_PREFIX = 'https://www.bing.com/search?q='

// Chrome 把裸单词标成 UNKNOWN 交给自动补全；这里没有补全服务，
// 已知站点直接补全 .com，其余输入走默认搜索引擎。
const SITE_SHORTCUTS: Record<string, string> = {
  google: 'google.com',
  baidu: 'baidu.com',
  github: 'github.com',
  bilibili: 'bilibili.com',
  youtube: 'youtube.com',
  zhihu: 'zhihu.com',
  weibo: 'weibo.com',
  taobao: 'taobao.com',
  jd: 'jd.com',
  douyin: 'douyin.com',
  bing: 'bing.com',
  x: 'x.com',
  twitter: 'x.com',
}

export function resolveBrowserAddress(raw: string): string {
  const value = raw.trim()
  if (!value) return 'about:blank'
  if (HAS_SCHEME.test(value)) return value
  if (LOCAL_HOST.test(value) || IPV4.test(value)) return `http://${value}`
  if (HOST_WITH_TLD.test(value)) return `https://${value}`
  if (SINGLE_LABEL.test(value)) {
    const site = SITE_SHORTCUTS[value.toLowerCase()]
    if (site) return `https://${site}`
  }
  return `${SEARCH_PREFIX}${encodeURIComponent(value)}`
}

/** Tab label: prefer the registrable site name, then the page title. */
export function browserSiteLabel(url: string | undefined, title?: string): string {
  if (url) {
    try {
      const parsed = new URL(url)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        const host = parsed.hostname.replace(/^www\./i, '')
        if (host) {
          if (host.includes(':') || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return host
          const labels = host.split('.')
          return labels.length > 1 ? labels[labels.length - 2] : host
        }
      }
    } catch {
      // fall through to the page title
    }
  }
  const fallback = (title ?? '').trim()
  if (fallback && !/^(about:|chrome-error:)/i.test(fallback)) return fallback.slice(0, 40)
  return '新网页'
}
