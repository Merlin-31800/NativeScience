import { describe, expect, it } from 'bun:test'
import { buildFastResult, cacheKey, planFastTask } from '../../src/main/browser/fastTask'

const BILI = 'https://search.bilibili.com/all?keyword=S16%20%E8%8B%B1%E9%9B%84%E8%81%94%E7%9B%9F&order=click'

describe('fastTask planning', () => {
  it('plans only public URL-addressed read pages', () => {
    expect(planFastTask(`打开 ${BILI} ，取前 3 个视频`, true)).toMatchObject({
      kind: 'bilibili-search',
      topN: 3,
      ttlClass: 'list',
    })
    expect(planFastTask('打开 https://www.bing.com/search?q=Nexus+AI 取前 3 条', true)).toMatchObject({
      kind: 'search-results',
    })
    expect(planFastTask('打开 https://en.wikipedia.org/wiki/League_of_Legends 念第一段', true)).toMatchObject({
      kind: 'wikipedia-lead',
      ttlClass: 'static',
    })
    expect(planFastTask('看下 https://github.com/electron/electron 的 star', true)).toMatchObject({
      kind: 'github-repo',
    })
    expect(planFastTask('打开B站找S16最火的3个视频', true)).toBeNull()
    expect(planFastTask(`打开 ${BILI}`, false)).toBeNull()
    expect(planFastTask('看下 https://github.com/electron/electron/issues', true)).toBeNull()
  })

  it('does not hijack a URL-backed goal that asks for more than the extractor returns', () => {
    expect(
      planFastTask('打开 https://github.com/facebook/react 看看最新的 issue 列表里有什么', true)
    ).toBeNull()
    expect(
      planFastTask(
        '打开 https://search.bilibili.com/all?keyword=S16，只看播放量超 100 万、按最新排序',
        true
      )
    ).toBeNull()
    expect(
      planFastTask('打开 https://en.wikipedia.org/wiki/League_of_Legends 总结章节内容', true)
    ).toBeNull()
    expect(
      planFastTask('打开 https://www.bing.com/search?q=Nexus+取前 3 条，然后点开第一条详情', true)
    ).toBeNull()
    expect(
      planFastTask('打开 https://github.com/facebook/react 的 license 是什么', true)
    ).toBeNull()
    expect(
      planFastTask('打开 https://github.com/facebook/react 看看 README', true)
    ).toBeNull()
    expect(
      planFastTask('打开 https://github.com/facebook/react 这个仓库是做什么的', true)
    ).toBeNull()
  })

  it('keeps the cache key stable across fragments and tracking params', () => {
    const base = planFastTask(`打开 ${BILI}`, true)!
    expect(cacheKey(planFastTask(`打开 ${BILI}#comments`, true)!)).toBe(cacheKey(base))
    const tracked = planFastTask(
      '打开 https://search.bilibili.com/all?keyword=S16+%E8%8B%B1%E9%9B%84%E8%81%94%E7%9B%9F&order=click&spm_id_from=333.788',
      true
    )!
    expect(cacheKey(tracked)).toBe(cacheKey(base))
  })

  it('builds a completed result with one evidence entry per row', () => {
    const plan = planFastTask(`打开 ${BILI} 取前 2 条`, true)!
    const rows = [
      { title: 'v1', up: 'u1', play: '1万', link: 'https://www.bilibili.com/video/BV1' },
      { title: 'v2', up: 'u2', play: '2万', link: 'https://www.bilibili.com/video/BV2' },
    ]
    const result = buildFastResult(plan, rows, Date.now(), false)
    expect(result?.status).toBe('completed')
    expect(result?.data).toEqual(rows)
    expect(result?.evidence).toHaveLength(2)
    expect(buildFastResult(plan, [], Date.now(), false)).toBeNull()
  })

  it('builds a wikipedia result and rejects empty objects', () => {
    const plan = planFastTask('打开 https://en.wikipedia.org/wiki/League_of_Legends 念第一段', true)!
    const result = buildFastResult(plan, { title: 'League of Legends', paragraph: 'A long paragraph.' }, Date.now(), true)
    expect(result?.summary).toContain('缓存命中')
    expect(result?.evidence[0].quote).toContain('A long paragraph')
    expect(buildFastResult(plan, {}, Date.now(), false)).toBeNull()
  })
})
