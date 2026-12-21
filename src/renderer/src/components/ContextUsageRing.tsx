import React from 'react'

export interface ContextUsageRingProps {
  /** 已用比例（0-1）；null 表示暂无用量数据（只画底环）。 */
  ratio: number | null
  size?: number
  title?: string
  ariaLabel: string
  className?: string
  testId?: string
}

/**
 * 上下文用量进度环（对齐 ZCode 工具栏触发器的环形指示器）：
 * 底环 + 按 used/size 比例绘制的进度弧（-90° 起、圆头）。
 */
export const ContextUsageRing: React.FC<ContextUsageRingProps> = ({
  ratio,
  size = 14,
  title,
  ariaLabel,
  className = '',
  testId
}) => {
  const stroke = 2
  const radius = (size - stroke) / 2
  const circumference = 2 * Math.PI * radius
  const clamped = ratio === null ? 0 : Math.min(1, Math.max(0, ratio))
  const dash = circumference * clamped

  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      className={`shrink-0 ${className}`}
      role="img"
      aria-label={ariaLabel}
      data-testid={testId}
      data-ratio={ratio === null ? 'none' : clamped.toFixed(4)}
    >
      {title ? <title>{title}</title> : null}
      <circle
        cx={size / 2}
        cy={size / 2}
        r={radius}
        fill="none"
        stroke="currentColor"
        strokeWidth={stroke}
        opacity={0.25}
      />
      {clamped > 0 && (
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke="currentColor"
          strokeWidth={stroke}
          strokeLinecap="round"
          strokeDasharray={`${dash} ${circumference - dash}`}
          transform={`rotate(-90 ${size / 2} ${size / 2})`}
        />
      )}
    </svg>
  )
}
