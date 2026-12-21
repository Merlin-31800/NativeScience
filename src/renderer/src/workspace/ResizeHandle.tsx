import { useRef, useState, useEffect } from 'react'
import { clampNormalizedSizes } from './layout-model'

/**
 * 两阶段拖宽(计划 §4.4,终审修订版):
 * 拖动中只更新父组的本地 preview(flexGrow),pointerup 才写 store(resizeSplit,
 * clampNormalizedSizes 归一)。相邻对算法:Δratio 只分给相邻两格,双侧钳制。
 *
 * 质感升级:
 * - 隐形胶囊把手(Grip Handle): 常态微隐,Hover 柔和浮现,Drag 高光微光;
 * - 加宽 16px 敏锐命中区,彻底告别 1px 细线难抓问题;
 * - 全局指针锁定与光标保活,推拉丝滑毫无跳变卡顿。
 */
function applyResizePair(
  base: number[],
  index: number,
  deltaRatio: number,
  min = 0.1
): number[] {
  if (index < 0 || index + 1 >= base.length) return base
  const out = [...base]
  const pair = out[index] + out[index + 1]
  let a = out[index] + deltaRatio
  const lo = Math.min(min, pair / 2)
  a = Math.max(lo, Math.min(pair - lo, a))
  out[index] = a
  out[index + 1] = pair - a
  return out
}

export function ResizeHandle({
  direction,
  index,
  sizes,
  minPixels = 0,
  onPreview,
  onCommit
}: {
  direction: 'horizontal' | 'vertical'
  index: number
  sizes: number[]
  minPixels?: number
  onPreview: (sizes: number[]) => void
  onCommit: (sizes: number[]) => void
}) {
  const [isDragging, setIsDragging] = useState(false)
  const drag = useRef<{ start: number; base: number[]; containerSize: number; latest: number[] } | null>(
    null
  )
  const horizontal = direction === 'horizontal'

  // 结束时无条件清空而非快照恢复:并发拖拽源(右栏/AI 面板)或上次异常残留会把
  // 'none' 烘焙回 body,正文从此选不中(Word 对齐 P0-A1,见 docs/Word对齐-1比1链路对比.md)
  useEffect(() => {
    if (isDragging) {
      document.body.style.cursor = horizontal ? 'col-resize' : 'row-resize'
      document.body.style.userSelect = 'none'
      return () => {
        document.body.style.cursor = ''
        document.body.style.userSelect = ''
      }
    }
  }, [isDragging, horizontal])

  return (
    <div
      role="separator"
      aria-orientation={direction}
      data-testid="resize-handle"
      className={
        horizontal
          ? 'w-px shrink-0 cursor-col-resize relative select-none bg-[#ece7dd] dark:bg-[#2a261e]'
          : 'h-px shrink-0 cursor-row-resize relative select-none bg-[#ece7dd] dark:bg-[#2a261e]'
      }
      onPointerDown={(e) => {
        e.stopPropagation()
        e.preventDefault()
        const parent = e.currentTarget.parentElement
        const rect = parent?.getBoundingClientRect()
        drag.current = {
          start: horizontal ? e.clientX : e.clientY,
          base: sizes,
          containerSize: Math.max(1, horizontal ? (rect?.width ?? 1) : (rect?.height ?? 1)),
          latest: sizes
        }
        setIsDragging(true)
        e.currentTarget.setPointerCapture(e.pointerId)
      }}
      onPointerMove={(e) => {
        const d = drag.current
        if (!d) return
        const delta = ((horizontal ? e.clientX : e.clientY) - d.start) / d.containerSize
        d.latest = applyResizePair(d.base, index, delta, Math.max(0.1, minPixels / d.containerSize))
        onPreview(d.latest)
      }}
      onPointerUp={(e) => {
        const d = drag.current
        drag.current = null
        setIsDragging(false)
        if (!d) return
        try {
          e.currentTarget.releasePointerCapture(e.pointerId)
        } catch {}
        onCommit(clampNormalizedSizes(d.latest))
      }}
      onPointerCancel={() => {
        const d = drag.current
        drag.current = null
        setIsDragging(false)
        if (d) onCommit(clampNormalizedSizes(d.latest))
      }}
      onLostPointerCapture={() => {
        // pointerup 在窗口失活等场景可能不再送达;捕获丢失即收尾,避免 isDragging
        // 卡 true、body 上残留 user-select:none(正常 pointerup 路径此处已无 drag)
        const d = drag.current
        drag.current = null
        setIsDragging(false)
        if (d) onCommit(clampNormalizedSizes(d.latest))
      }}
    >
      {/* 敏锐命中区(视觉 1px 细线，真实抓取区扩展至 16px) */}
      <div
        className={
          horizontal
            ? 'absolute inset-y-0 -left-2 -right-2 z-10'
            : 'absolute inset-x-0 -top-2 -bottom-2 z-10'
        }
      />
    </div>
  )
}
