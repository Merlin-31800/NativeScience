export function CardIcon({ type, className = 'w-7 h-7' }: { type: string; className?: string }) {
  switch (type) {
    case 'laptop':
      return (
        <svg viewBox="0 0 24 24" className={className} fill="none">
          {/* Laptop Screen */}
          <rect
            x="3.5"
            y="4"
            width="17"
            height="11"
            rx="1.5"
            fill="#60a5fa"
            stroke="#1e293b"
            strokeWidth="1.6"
          />
          {/* Inner Screen Gloss */}
          <path d="M5 5.5h14v8H5z" fill="#93c5fd" opacity="0.4" />
          {/* Base Stand */}
          <path
            d="M1.5 18.5h21l-2.5-3.5h-16L1.5 18.5z"
            fill="#cbd5e1"
            stroke="#1e293b"
            strokeWidth="1.6"
            strokeLinejoin="round"
          />
          {/* Notch */}
          <line x1="10.5" y1="15" x2="13.5" y2="15" stroke="#94a3b8" strokeWidth="1" strokeLinecap="round" />
        </svg>
      )
    case 'plane':
      return (
        <svg viewBox="0 0 24 24" className={className} fill="currentColor">
          <path
            d="M21.5 4.5c.3.5.1 1.2-.4 1.7l-4.2 4.2 2.3 8.1c.1.5-.1 1-.5 1.3-.4.3-1 .2-1.4-.2l-4-4.5-3.3 2.1v2.3c0 .4-.2.7-.6.9-.4.2-.8.1-1.1-.1l-1.9-1.9-1.9-1.9c-.2-.3-.3-.7-.1-1.1.2-.4.5-.6.9-.6h2.3l2.1-3.3-4.5-4c-.4-.4-.5-1-.2-1.4.3-.4.8-.6 1.3-.5l8.1 2.3 4.2-4.2c.5-.5 1.2-.7 1.7-.4.5.3.8.8.8 1.5z"
            fill="#18181b"
          />
        </svg>
      )
    case 'sun':
      return (
        <svg viewBox="0 0 24 24" className={className}>
          {/* 12-Pointed Sunburst */}
          <path
            d="M12 2l2.2 3.1 3.7-1.1.7 3.7 3.5 1.4-1 3.7 2.6 2.7-2.6 2.7 1 3.7-3.5 1.4-.7 3.7-3.7-1.1L12 22l-2.2-3.1-3.7 1.1-.7-3.7-3.5-1.4 1-3.7-2.6-2.7 2.6-2.7-1-3.7 3.5-1.4.7-3.7 3.7 1.1L12 2z"
            fill="#fbbf24"
            stroke="#18181b"
            strokeWidth="1.6"
            strokeLinejoin="round"
          />
          {/* Center glow */}
          <circle cx="12" cy="12" r="4.5" fill="#f59e0b" />
        </svg>
      )
    case 'wallet':
      return (
        <svg viewBox="0 0 24 24" className={className}>
          {/* Money Bag */}
          <path
            d="M12 3.5c-2.2 0-3.5 1.2-3.5 2.5 0 .8.5 1.5 1.2 2-2.5 1.2-4.7 3.8-4.7 8 0 3 3.1 4.5 7 4.5s7-1.5 7-4.5c0-4.2-2.2-6.8-4.7-8 .7-.5 1.2-1.2 1.2-2 0-1.3-1.3-2.5-3.5-2.5z"
            fill="#facc15"
            stroke="#18181b"
            strokeWidth="1.6"
            strokeLinejoin="round"
          />
          {/* Bag Tie Rope */}
          <path d="M9 7.8c1.5.5 4.5.5 6 0" stroke="#b45309" strokeWidth="1.4" strokeLinecap="round" />
          {/* Green Dollar Sign */}
          <text
            x="12"
            y="17.2"
            textAnchor="middle"
            fill="#15803d"
            fontSize="10"
            fontWeight="bold"
            fontFamily="Arial, sans-serif"
          >
            $
          </text>
        </svg>
      )
    case 'sleep':
      return (
        <svg viewBox="0 0 24 24" className={className}>
          {/* Smiley Face */}
          <circle cx="12" cy="13" r="8.5" fill="#fbbf24" stroke="#18181b" strokeWidth="1.6" />
          {/* Sleeping Closed Eyes */}
          <path d="M7.8 11.8c.8-.7 1.8-.7 2.4 0M13.8 11.8c.8-.7 1.8-.7 2.4 0" stroke="#18181b" strokeWidth="1.4" strokeLinecap="round" />
          {/* Snoring Mouth */}
          <ellipse cx="12" cy="16.5" rx="1.8" ry="1.4" fill="#18181b" />
          {/* Blue Zzz */}
          <text
            x="17"
            y="7.5"
            fill="#2563eb"
            fontSize="7"
            fontWeight="900"
            fontFamily="Arial, sans-serif"
            fontStyle="italic"
          >
            Z
          </text>
          <text
            x="14"
            y="6.2"
            fill="#3b82f6"
            fontSize="5.5"
            fontWeight="900"
            fontFamily="Arial, sans-serif"
            fontStyle="italic"
          >
            z
          </text>
        </svg>
      )
    default:
      return (
        <svg viewBox="0 0 24 24" className={className} fill="none" stroke="currentColor" strokeWidth="2">
          <circle cx="12" cy="12" r="9" />
          <polyline points="12 6 12 12 16 14" />
        </svg>
      )
  }
}
