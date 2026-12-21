import { describe, it, expect } from 'vitest'
import { parseMessageWithArtifacts, extractArtifacts } from '../../src/renderer/src/utils/artifactParser'

describe('artifactParser - 产物流式解析器', () => {
  it('纯文本消息无标签时返回单文本段', () => {
    const raw = '你好！这是一个普通回答，没有产物。'
    const segments = parseMessageWithArtifacts(raw)
    expect(segments).toEqual([{ type: 'text', content: raw }])
    expect(extractArtifacts(raw)).toHaveLength(0)
  })

  it('单产物完整闭合时正确提取', () => {
    const raw = `请查看以下代码：
<antArtifact identifier="counter-app" type="application/vnd.ant.react" title="计数器" language="tsx">
export default function Counter() { return <div>Count: 0</div>; }
</antArtifact>
希望对你有帮助！`

    const segments = parseMessageWithArtifacts(raw)
    expect(segments).toHaveLength(3)

    expect(segments[0]).toEqual({
      type: 'text',
      content: '请查看以下代码：\n'
    })

    expect(segments[1]).toEqual({
      type: 'artifact',
      identifier: 'counter-app',
      title: '计数器',
      artifactType: 'application/vnd.ant.react',
      language: 'tsx',
      content: 'export default function Counter() { return <div>Count: 0</div>; }\n',
      isComplete: true
    })

    expect(segments[2]).toEqual({
      type: 'text',
      content: '\n希望对你有帮助！'
    })
  })

  it('流式生成中（未闭合标签）正确标记 isComplete: false', () => {
    const raw = `开始生成：
<antArtifact identifier="streaming-card" type="text/html" title="HTML卡片">
<h1>Hello World</h1>
<p>Incomplete...`

    const segments = parseMessageWithArtifacts(raw, true)
    expect(segments).toHaveLength(2)

    const art = segments[1]
    expect(art.type).toBe('artifact')
    if (art.type === 'artifact') {
      expect(art.identifier).toBe('streaming-card')
      expect(art.title).toBe('HTML卡片')
      expect(art.artifactType).toBe('text/html')
      expect(art.isComplete).toBe(false)
      expect(art.content).toContain('<h1>Hello World</h1>')
    }
  })

  it('单消息中包含多个产物能按序解析', () => {
    const raw = `第一个产物：
<antArtifact identifier="doc-1" type="text/markdown" title="文档一">
# Header 1
</antArtifact>
中间过度文本
<antArtifact identifier="script-2" type="application/vnd.ant.code" title="脚本二" language="python">
print("hello")
</antArtifact>
结尾。`

    const artifacts = extractArtifacts(raw)
    expect(artifacts).toHaveLength(2)
    expect(artifacts[0].identifier).toBe('doc-1')
    expect(artifacts[0].title).toBe('文档一')
    expect(artifacts[1].identifier).toBe('script-2')
    expect(artifacts[1].title).toBe('脚本二')
    expect(artifacts[1].language).toBe('python')
  })
})
