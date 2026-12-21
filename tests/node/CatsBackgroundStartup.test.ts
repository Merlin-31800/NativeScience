import { describe, expect, it } from 'vitest'
import { shouldStartCatsHeadlessly } from '../../src/main/cats/catsStartupPolicy'

// P0: `--native-science-background` launches never call createWindow(), so the
// Cats sidecar (and its onReady hooks: automation runner + Feishu WS sync) must
// be warmed from whenReady() through scheduleCatsPrewarm().
describe('shouldStartCatsHeadlessly (background Cats startup policy)', () => {
  it('starts the Cats sidecar on a --native-science-background launch', () => {
    expect(shouldStartCatsHeadlessly({ background: true, remoteServiceEnabled: false })).toBe(true)
  })

  it('starts headlessly when a background launch also has the remote service enabled', () => {
    expect(shouldStartCatsHeadlessly({ background: true, remoteServiceEnabled: true })).toBe(true)
  })

  it('starts headlessly when the remote service is enabled on its own', () => {
    expect(shouldStartCatsHeadlessly({ background: false, remoteServiceEnabled: true })).toBe(true)
  })

  it('leaves the normal desktop launch to createWindow() prewarm', () => {
    expect(shouldStartCatsHeadlessly({ background: false, remoteServiceEnabled: false })).toBe(false)
  })

  it('treats remoteServiceEnabled as false when omitted', () => {
    expect(shouldStartCatsHeadlessly({ background: true })).toBe(true)
    expect(shouldStartCatsHeadlessly({ background: false })).toBe(false)
  })
})