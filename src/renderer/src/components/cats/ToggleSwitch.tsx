import React from 'react'

export interface ToggleSwitchProps {
  checked: boolean
  disabled?: boolean
  className?: string
  'data-testid'?: string
  'aria-label'?: string
  size?: 'sm' | 'md'
  /** Kept input-like so existing call sites/tests using e.target.checked stay compatible. */
  onChange: (event: React.ChangeEvent<HTMLInputElement>) => void
}

/**
 * Orca-style pill switch. Uses role="switch" + aria-checked and supports
 * Space/Enter explicitly (jsdom keydown does not synthesize button clicks).
 */
export const ToggleSwitch: React.FC<ToggleSwitchProps> = ({
  checked,
  disabled = false,
  className = '',
  'data-testid': testId,
  'aria-label': ariaLabel,
  size = 'md',
  onChange,
}) => {
  const emitChange = () => {
    if (disabled) return
    onChange({ target: { checked: !checked } } as unknown as React.ChangeEvent<HTMLInputElement>)
  }

  const handleKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== ' ' && event.key !== 'Enter') return
    event.preventDefault()
    if (event.nativeEvent.repeat) return
    emitChange()
  }

  const trackSize = size === 'sm' ? 'h-4 w-7' : 'h-5 w-9'
  const thumbSize = size === 'sm' ? 'h-3 w-3' : 'h-4 w-4'
  const thumbOffset = size === 'sm' ? (checked ? 'translate-x-3.5' : 'translate-x-0.5') : checked ? 'translate-x-4' : 'translate-x-0.5'

  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      data-testid={testId}
      disabled={disabled}
      onClick={emitChange}
      onKeyDown={handleKeyDown}
      className={`relative inline-flex shrink-0 items-center rounded-full border border-transparent p-0 align-middle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#c96442]/60 focus-visible:ring-offset-1 focus-visible:ring-offset-white dark:focus-visible:ring-offset-neutral-900 disabled:cursor-not-allowed disabled:opacity-50 ${
        checked ? 'bg-neutral-900 dark:bg-neutral-100' : 'bg-neutral-200 dark:bg-neutral-700'
      } ${trackSize} ${className}`}
    >
      <span
        aria-hidden="true"
        className={`inline-block rounded-full bg-white dark:bg-neutral-900 shadow-sm transition-transform ${thumbSize} ${thumbOffset}`}
      />
    </button>
  )
}

export default ToggleSwitch