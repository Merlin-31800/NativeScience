import { describe, expect, it } from 'vitest'
import { normalizeImageDataUrl, openAiMessageContent, splitDataUrl } from '../../src/main/agent/providers/LLMProvider'
import { sanitizeConversationHistory } from '../../src/main/agent/utils/messageSanitizer'

describe('LLM image message encoding', () => {
  it('splits validated base64 data URLs', () => {
    expect(splitDataUrl('data:image/png;base64,QUJD')).toEqual({ mimeType: 'image/png', data: 'QUJD' })
    expect(splitDataUrl('file:///tmp/image.png')).toBeNull()
  })

  it('rejects non-image, malformed, and oversized inline payloads', () => {
    expect(normalizeImageDataUrl('data:text/plain;base64,QUJD')).toBeNull()
    expect(normalizeImageDataUrl('data:image/png;base64,not-base64')).toBeNull()
    expect(normalizeImageDataUrl(`data:image/png;base64,${Buffer.from('12345').toString('base64')}`, 4)).toBeNull()
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    expect(normalizeImageDataUrl(`data:image/png;base64,${png}`)?.mimeType).toBe('image/png')
  })

  it('encodes user text and images as OpenAI content parts', () => {
    expect(openAiMessageContent({
      role: 'user',
      content: 'Describe this',
      images: [{ dataUrl: 'data:image/png;base64,QUJD', mimeType: 'image/png', name: 'clip.png' }]
    })).toEqual([
      { type: 'text', text: 'Describe this' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } }
    ])
  })

  it('keeps images when consecutive user messages are merged', () => {
    const merged = sanitizeConversationHistory([
      { role: 'user', content: 'first', images: [{ dataUrl: 'data:image/png;base64,AAA', mimeType: 'image/png' }] },
      { role: 'user', content: 'second', images: [{ dataUrl: 'data:image/jpeg;base64,BBB', mimeType: 'image/jpeg' }] }
    ])
    expect(merged).toHaveLength(1)
    expect(merged[0].images?.map((image) => image.mimeType)).toEqual(['image/png', 'image/jpeg'])
  })
})
