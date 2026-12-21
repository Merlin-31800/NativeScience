import { describe, expect, it } from 'bun:test'
import { pointerToFrame } from '../../src/shared/browserCoords'

describe('pointerToFrame', () => {
  it('maps pane coordinates to frame pixels', () => {
    expect(
      pointerToFrame(50, 50, { left: 0, top: 0, width: 100, height: 100 }, { width: 1280, height: 800 })
    ).toEqual({ x: 640, y: 400 })
  })

  it('accounts for letterbox offsets and clamps', () => {
    expect(
      pointerToFrame(150, 100, { left: 100, top: 50, width: 100, height: 100 }, { width: 1280, height: 800 })
    ).toEqual({ x: 640, y: 400 })
    expect(
      pointerToFrame(9999, 9999, { left: 0, top: 0, width: 100, height: 100 }, { width: 1280, height: 800 })
    ).toEqual({ x: 1279, y: 799 })
  })

  it('returns zero for empty rectangles', () => {
    expect(pointerToFrame(1, 1, { left: 0, top: 0, width: 0, height: 0 }, { width: 1280, height: 800 })).toEqual({
      x: 0,
      y: 0,
    })
  })
})
