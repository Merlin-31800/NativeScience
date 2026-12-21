import type { BrowserEvidence, BrowserTaskResult } from '../../shared/browserAgent'
import type { CacheTtlClass } from './browserCache'

export type FastTaskKind = 'bilibili-search' | 'search-results' | 'wikipedia-lead' | 'github-repo'

export interface FastTaskPlan {
  kind: FastTaskKind
  url: string
  ttlClass: CacheTtlClass
  topN: number
}

const URL_RE = /https?:\/\/[^\s'"<>）)，。]+/i

export function firstUrl(text: string): string | null {
  const match = (text || '').match(URL_RE)
  return match ? match[0].replace(/[.,;]+$/, '') : null
}

function topNFrom(goal: string): number {
  const match = goal.match(/(?:top\s*|前\s*)(\d+)|(\d+)\s*(?:个|条)/i)
  const value = Number(match?.[1] ?? match?.[2] ?? 3)
  return Math.min(10, Math.max(1, Number.isFinite(value) ? value : 3))
}

// The fast path only surfaces the page's default extraction. Any extra action
// the user asked for (filter, sort, click, login, download, multi-step) must go
// to the agent instead, otherwise a URL match silently answers a different goal.
const ACTION_BLOCKERS =
  /点击|点开|翻页|下一页|上一页|第\s*[0-9一二三四五六七八九十]+\s*页|筛选|过滤|排序|按.{0,8}(排序|筛选|最新|最热)|登录|注册|下载|上传|提交|填写|表单|支付|付款|下单|购买|验证码|人机验证|滑块|展开|收起|切换|多标签|新标签|滚动|详情页|进入详情|打开链接/i
const SEARCH_BLOCKERS =
  /播放量|评分|评论|点赞|收藏|销量|价格|库存|最新|最热|最多|最高|最低|超过|大于|小于|排名|榜单|发布日期|发布时间/i
const GITHUB_BLOCKERS =
  /issue|pull\s*request|commit|代码|分支|文件|目录|contributor|topic|release\s*notes|更新日志|贡献者|提交记录|readme|license|许可|语言|language|描述|做什么|历史|趋势|变化|history|trend|timeline/i
const GITHUB_FIELDS = /star|fork|release|版本|发布|星标|星星/i
const WIKI_BLOCKERS = /章节|参考文献|历史|目录|表格|信息框|分类|模板|来源|编辑记录/i

/** True only when the goal asks for exactly what the URL's default extractor returns. */
export function fastTaskEligible(goal: string, kind: FastTaskKind): boolean {
  if ((goal.match(/https?:\/\//gi) ?? []).length > 1) return false
  if (ACTION_BLOCKERS.test(goal)) return false
  if (kind === 'bilibili-search' || kind === 'search-results') return !SEARCH_BLOCKERS.test(goal)
  // GitHub's extractor only returns stars/forks/release; anything else
  // (README, license, description, language) must go to the agent.
  if (kind === 'github-repo') return !GITHUB_BLOCKERS.test(goal) && GITHUB_FIELDS.test(goal)
  if (kind === 'wikipedia-lead') return !WIKI_BLOCKERS.test(goal)
  return false
}

/** Only URL-addressed, public, read-only pages get the deterministic path. */
export function planFastTask(goal: string, enabled = true): FastTaskPlan | null {
  if (!enabled) return null
  const raw = firstUrl(goal)
  if (!raw) return null
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (!/^https?:$/.test(url.protocol)) return null
  const host = url.hostname.toLowerCase()
  const topN = topNFrom(goal)

  if (host === 'search.bilibili.com' || (host === 'www.bilibili.com' && url.pathname.startsWith('/search'))) {
    return fastTaskEligible(goal, 'bilibili-search')
      ? { kind: 'bilibili-search', url: url.toString(), ttlClass: 'list', topN }
      : null
  }
  if (
    (host === 'www.bing.com' || host === 'bing.com') && url.pathname.startsWith('/search') ||
    (host === 'www.google.com' || host === 'google.com') && url.pathname.startsWith('/search') ||
    (host === 'www.baidu.com' || host === 'baidu.com') && url.pathname.startsWith('/s')
  ) {
    return fastTaskEligible(goal, 'search-results')
      ? { kind: 'search-results', url: url.toString(), ttlClass: 'search', topN }
      : null
  }
  if (host.endsWith('wikipedia.org') && url.pathname.startsWith('/wiki/')) {
    return fastTaskEligible(goal, 'wikipedia-lead')
      ? { kind: 'wikipedia-lead', url: url.toString(), ttlClass: 'static', topN }
      : null
  }
  if (host === 'github.com') {
    const parts = url.pathname.split('/').filter(Boolean)
    if (parts.length === 2 && fastTaskEligible(goal, 'github-repo')) {
      return { kind: 'github-repo', url: url.toString(), ttlClass: 'static', topN }
    }
  }
  return null
}

function canonicalKeyUrl(plan: FastTaskPlan): string {
  try {
    const url = new URL(plan.url)
    url.hash = ''
    if (plan.kind === 'bilibili-search') {
      const keyword = (url.searchParams.get('keyword') ?? url.searchParams.get('q') ?? '')
        .trim()
        .replace(/\s+/g, ' ')
      const order = url.searchParams.get('order') ?? ''
      return `${url.origin}${url.pathname}?keyword=${encodeURIComponent(keyword)}&order=${encodeURIComponent(order)}`
    }
    if (plan.kind === 'search-results') {
      const q = (url.searchParams.get('q') ?? url.searchParams.get('wd') ?? '').trim().replace(/\s+/g, ' ')
      return `${url.origin}${url.pathname}?q=${encodeURIComponent(q)}`
    }
    if (plan.kind === 'wikipedia-lead') {
      return `${url.origin}${decodeURIComponent(url.pathname).replace(/\s+/g, '_')}`
    }
    if (plan.kind === 'github-repo') {
      return `${url.origin}${url.pathname.replace(/\/+$/, '').toLowerCase()}`
    }
    return url.toString()
  } catch {
    return plan.url
  }
}

export function cacheKey(plan: FastTaskPlan): string {
  return `${plan.kind}|${canonicalKeyUrl(plan)}|${plan.topN}`
}

export function extractExpression(plan: FastTaskPlan): string {
  if (plan.kind === 'bilibili-search') return bilibiliExtractor(plan.topN)
  if (plan.kind === 'search-results') return searchExtractor(plan.topN)
  if (plan.kind === 'wikipedia-lead') return wikipediaExtractor()
  return githubExtractor()
}

function bilibiliExtractor(topN: number): string {
  return `(() => {
    const seen = new Set();
    const rows = [];
    for (const el of document.querySelectorAll('.bili-video-card')) {
      const title = el.querySelector('h3, .bili-video-card__info--tit')?.textContent?.trim().replace(/\\s+/g, ' ');
      const up = el.querySelector('.bili-video-card__info--author')?.textContent?.trim();
      const play = el.querySelector('.bili-video-card__stats--item')?.textContent?.trim();
      const link = el.querySelector('a')?.href;
      if (title && link && !seen.has(title)) { seen.add(title); rows.push({ title, up, play, link }); }
      if (rows.length >= ${topN}) break;
    }
    return rows;
  })()`
}

function searchExtractor(topN: number): string {
  return `(() => {
    const sets = [
      { root: '#b_results > li.b_algo', title: 'h2 a', link: 'h2 a', snippet: '.b_caption p' },
      { root: 'div.g', title: 'h3', link: 'a[href]', snippet: '[data-sncf], span.aCOpRe' },
      { root: '#content_left .result, #content_left .c-container', title: 'h3', link: 'h3 a, a', snippet: '.c-abstract, [class*=content-right]' },
    ];
    for (const set of sets) {
      const rows = [];
      for (const el of document.querySelectorAll(set.root)) {
        const titleEl = el.querySelector(set.title);
        const linkEl = el.querySelector(set.link);
        const title = titleEl?.textContent?.trim().replace(/\\s+/g, ' ');
        const link = linkEl?.href || '';
        if (!title || !link) continue;
        rows.push({ title, link, snippet: el.querySelector(set.snippet)?.textContent?.trim().replace(/\\s+/g, ' ').slice(0, 160) || '' });
        if (rows.length >= ${topN}) break;
      }
      if (rows.length) return rows;
    }
    return [];
  })()`
}

function wikipediaExtractor(): string {
  return `(() => {
    const title = document.querySelector('#firstHeading')?.textContent?.trim() || document.title;
    const paragraphs = Array.from(document.querySelectorAll('#mw-content-text p'));
    const paragraph = paragraphs.map((p) => p.textContent?.trim().replace(/\\s+/g, ' ') || '').find((text) => text.length > 60) || '';
    return { title, paragraph };
  })()`
}

function githubExtractor(): string {
  return `(() => {
    const pick = (selector) => document.querySelector(selector)?.textContent?.trim() || '';
    const release = document.querySelector('a[href*="/releases/tag/"]')?.textContent?.trim().replace(/\\s+/g, ' ') || '';
    return {
      stars: pick('#repo-stars-counter-star'),
      forks: pick('#repo-network-counter'),
      release,
      title: document.title,
    };
  })()`
}

function rowQuote(row: Record<string, unknown>): string {
  const parts = [row.title, row.up, row.play, row.snippet].filter((value) => typeof value === 'string' && value)
  return parts.join(' / ').slice(0, 240)
}

export function buildFastResult(
  plan: FastTaskPlan,
  data: unknown,
  fetchedAt: number,
  cached: boolean
): BrowserTaskResult | null {
  const stamp = new Date(fetchedAt).toISOString()
  if (Array.isArray(data)) {
    if (data.length === 0) return null
    const evidence: BrowserEvidence[] = data.map((row) => ({
      url: String((row as Record<string, unknown>)?.link || plan.url),
      quote: rowQuote(row as Record<string, unknown>),
      screenshot_ref: null,
    }))
    return {
      status: 'completed',
      summary: `${cached ? '缓存命中' : '快路径'}读取 ${data.length} 条结果（抓取于 ${stamp}）。`,
      data,
      evidence,
      unverified: [],
      blocked_reason: null,
    }
  }
  if (data && typeof data === 'object') {
    const record = data as Record<string, unknown>
    const text = String(record.paragraph || '')
    if (!text && !record.stars && !record.forks) return null
    return {
      status: 'completed',
      summary: `${cached ? '缓存命中' : '快路径'}读取页面内容（抓取于 ${stamp}）。`,
      data,
      evidence: [{ url: plan.url, quote: (text || `${record.stars || ''} stars / ${record.forks || ''} forks / ${record.release || ''}`).slice(0, 240), screenshot_ref: null }],
      unverified: [],
      blocked_reason: null,
    }
  }
  return null
}
