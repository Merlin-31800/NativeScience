export interface RectLike {
  left: number
  top: number
  width: number
  height: number
}

export interface SizeLike {
  width: number
  height: number
}

/** Map a pointer position inside the rendered pane to the page's pixel space. */
export function pointerToFrame(
  clientX: number,
  clientY: number,
  rect: RectLike,
  frame: SizeLike
): { x: number; y: number } {
  if (rect.width <= 0 || rect.height <= 0 || frame.width <= 0 || frame.height <= 0) {
    return { x: 0, y: 0 }
  }
  const x = Math.round(((clientX - rect.left) / rect.width) * frame.width)
  const y = Math.round(((clientY - rect.top) / rect.height) * frame.height)
  return {
    x: Math.max(0, Math.min(frame.width - 1, x)),
    y: Math.max(0, Math.min(frame.height - 1, y)),
  }
}
