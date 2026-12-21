export function TaskClockIcon({ className = 'w-14 h-14' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 48 48"
      className={className}
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      role="img"
      aria-label="Clock"
    >
      {/* Outer Circle Ring */}
      <circle
        cx="24"
        cy="24"
        r="21.5"
        stroke="#18181b"
        strokeWidth="3"
        fill="#ffffff"
        className="dark:fill-[#1a1814] dark:stroke-[#e4e4e7]"
      />

      {/* Clock Face 12 Tick Marks */}
      <line x1="24" y1="5.5" x2="24" y2="8" stroke="#71717a" strokeWidth="1.5" strokeLinecap="round" />
      <line x1="24" y1="40" x2="24" y2="42.5" stroke="#71717a" strokeWidth="1.5" strokeLinecap="round" />
      <line x1="5.5" y1="24" x2="8" y2="24" stroke="#71717a" strokeWidth="1.5" strokeLinecap="round" />
      <line x1="40" y1="24" x2="42.5" y2="24" stroke="#71717a" strokeWidth="1.5" strokeLinecap="round" />

      {/* Subtle Intermediary Hour Ticks */}
      <line x1="33.5" y1="7.5" x2="32.2" y2="9.7" stroke="#a1a1aa" strokeWidth="1.2" strokeLinecap="round" />
      <line x1="40.5" y1="14.5" x2="38.3" y2="15.8" stroke="#a1a1aa" strokeWidth="1.2" strokeLinecap="round" />
      <line x1="40.5" y1="33.5" x2="38.3" y2="32.2" stroke="#a1a1aa" strokeWidth="1.2" strokeLinecap="round" />
      <line x1="33.5" y1="40.5" x2="32.2" y2="38.3" stroke="#a1a1aa" strokeWidth="1.2" strokeLinecap="round" />
      <line x1="14.5" y1="40.5" x2="15.8" y2="38.3" stroke="#a1a1aa" strokeWidth="1.2" strokeLinecap="round" />
      <line x1="7.5" y1="33.5" x2="9.7" y2="32.2" stroke="#a1a1aa" strokeWidth="1.2" strokeLinecap="round" />
      <line x1="7.5" y1="14.5" x2="9.7" y2="15.8" stroke="#a1a1aa" strokeWidth="1.2" strokeLinecap="round" />
      <line x1="14.5" y1="7.5" x2="15.8" y2="9.7" stroke="#a1a1aa" strokeWidth="1.2" strokeLinecap="round" />

      {/* Hour Hand (pointing toward ~10:10) */}
      <line
        x1="24"
        y1="24"
        x2="16"
        y2="15"
        stroke="#18181b"
        strokeWidth="3.2"
        strokeLinecap="round"
        className="dark:stroke-[#f4f4f5]"
      />

      {/* Minute Hand (pointing toward ~2:00) */}
      <line
        x1="24"
        y1="24"
        x2="32.5"
        y2="15"
        stroke="#18181b"
        strokeWidth="2.4"
        strokeLinecap="round"
        className="dark:stroke-[#f4f4f5]"
      />

      {/* Second Hand (Red needle pointing toward ~4:40) */}
      <line
        x1="24"
        y1="24"
        x2="32"
        y2="33"
        stroke="#ef4444"
        strokeWidth="1.4"
        strokeLinecap="round"
      />

      {/* Center Pin */}
      <circle cx="24" cy="24" r="2.2" fill="#ef4444" />
      <circle cx="24" cy="24" r="1" fill="#ffffff" />
    </svg>
  )
}
